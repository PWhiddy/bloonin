/* Host regression checks for the real encoder, parser, scheduler and I2C
 * writes. Run using the command in README.md; no Pico hardware is required. */
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
static unsigned log_lines;
static char last_log[512];
static int test_printf(const char *format, ...) {
    va_list args;
    va_start(args, format);
    int result = vsnprintf(last_log, sizeof(last_log), format, args);
    va_end(args);
    ++log_lines;
    return result;
}
#define printf test_printf
#include "wspr_beacon.h"
#undef printf

static void parse(c90770_gps_monitor_state_t *gps, const char *payload, absolute_time_t captured) {
    char line[128];
    uint8_t checksum = 0;
    for (const char *p = payload; *p; ++p) checksum ^= (uint8_t)*p;
    snprintf(line, sizeof(line), "$%s*%02X\r\n", payload, checksum);
    c90770_parse_gps_line_at(gps, line, captured);
}

static void test_stream(void) {
    c90770_nmea_stream_t stream = {0};
    const char *chunks[] = {"noise$GPR", "MC,123", "*00\r", "\n"};
    unsigned complete = 0;
    for (unsigned i = 0; i < 4; ++i) {
        for (const char *p = chunks[i]; *p; ++p) {
            complete += c90770_nmea_stream_push(&stream, *p, 1000 + i);
        }
    }
    assert(complete == 1);
    assert(strcmp(stream.line, "$GPRMC,123*00\r\n") == 0);
    assert(stream.started_at == 1000);
    c90770_nmea_stream_push(&stream, '$', 2000);
    for (unsigned i = 0; i < 200; ++i) assert(!c90770_nmea_stream_push(&stream, 'x', 2001));
    assert(!c90770_nmea_stream_push(&stream, '\n', 2002));
    assert(!c90770_nmea_stream_push(&stream, '$', 3000));
    assert(c90770_nmea_stream_push(&stream, '\n', 3001));
    assert(stream.started_at == 3000);
}

static void test_gps_and_schedule(void) {
    c90770_gps_monitor_state_t gps = {0};
    wspr_beacon_schedule_t schedule = {.grid = WSPR_FALLBACK_GRID};
    assert(!wspr_beacon_should_start(&schedule, false, false, 1000000000));
    assert(wspr_beacon_should_start(&schedule, false, true, 1000));
    wspr_beacon_did_start(&schedule, 1000);
    assert(schedule.next_start == 120001000);
    assert(!wspr_beacon_should_start(&schedule, true, true, 1000));
    assert(!wspr_beacon_use_gps(&schedule, &gps, 1000));
    assert(strcmp(schedule.grid, WSPR_FALLBACK_GRID) == 0);

    parse(&gps, "GPGGA,120000,4807.038,N,01131.000,E,1,08,1.0,123,M,0,M,,", 10000000);
    parse(&gps, "GPRMC,120000.250,A,4807.038,N,01131.000,E,0,0,050926,,,A", 10000000);
    assert(gps.have_utc_time && gps.have_coordinates);
    assert(gps.utc_microsecond == 250000);
    assert(gps.utc_captured_at == 10000000);
    assert(wspr_beacon_use_gps(&schedule, &gps, 10100000));
    assert(strcmp(schedule.grid, "JN58") == 0);
    assert(schedule.next_start == 10750000);
    assert(!wspr_beacon_should_start(&schedule, false, false, 10749999));
    assert(wspr_beacon_should_start(&schedule, false, false, 10750000));
    assert(wspr_beacon_should_start(&schedule, false, true, 10750000));

    /* Subsequent NMEA sentences must not keep moving a selected slot. */
    parse(&gps, "GPRMC,120001.000,A,4807.038,N,01131.000,E,0,0,050926,,,A", 10750000);
    assert(wspr_beacon_use_gps(&schedule, &gps, 10750001));
    assert(schedule.next_start == 10750000);
    wspr_beacon_did_start(&schedule, 10750000);
    assert(!wspr_beacon_should_start(&schedule, true, true, 10750001));
    assert(schedule.next_start == 130750000);

    /* Fix loss cannot replace the last usable grid or stop clock holdover. */
    parse(&gps, "GPRMC,120002.0,V,,,,,,,050926,,,N", 11750000);
    assert(!gps.have_utc_time && !gps.have_coordinates);
    assert(!wspr_beacon_use_gps(&schedule, &gps, 11750000));
    assert(strcmp(schedule.grid, "JN58") == 0);
    assert(schedule.armed && schedule.next_start == 130750000);

    parse(&gps, "GPRMC,120003,A,4807.038,N,01131.000,E,0,0,050926,,,A", 12750000);
    assert(!wspr_beacon_use_gps(&schedule, &gps, 17750000)); // stale
    parse(&gps, "GPGGA,120004,,,,,0,00,99.9,,,,,,", 13750000);
    assert(!gps.have_coordinates);
    parse(&gps, "GPRMC,120005,A,nan,N,01131.000,E,0,0,050926,,,A", 14750000);
    assert(!gps.have_coordinates);
    parse(&gps, "GPRMC,120005,A,4807.038,,01131.000,E,0,0,050926,,,A", 14750000);
    assert(!gps.have_coordinates);
    parse(&gps, "GPRMC,120005.bad,A,4807.038,N,01131.000,E,0,0,050926,,,A", 14750000);
    assert(!gps.have_utc_time);

    parse(&gps, "GPRMC,235959.500,A,4807.038,N,01131.000,E,0,0,050926,,,A", 20000000);
    assert(wspr_next_utc_slot_at(&gps, 20000000) == 21500000);
    assert(wspr_next_utc_slot_at(&gps, 21500000) == 141500000);
    assert(wspr_next_utc_slot_at(&gps, 22000000) == 141500000);
    assert(wspr_next_utc_slot_at(&gps, 262000000) == 381500000);
    char invalid[] = "$GPRMC,120000,A*00\n";
    c90770_parse_gps_line(&gps, invalid);
    assert(gps.checksum_failures == 1);
}

static void assert_differential_outputs(void) {
    /* Both active drivers share MS0 and drive opposite phases at equal strength.
     * The independent R dividers must also match; MS1 is never used for tones. */
    assert((test_registers[16] & 0x80u) == 0);
    assert((test_registers[17] & 0x80u) == 0);
    assert((test_registers[16] & 0x0cu) == 0x0cu);
    assert((test_registers[17] & 0x0cu) == 0x08u);
    assert(((test_registers[16] ^ test_registers[17]) & 0x10u) != 0);
    assert((test_registers[16] & 3u) == SI5351A_CLK0_DRIVE);
    assert((test_registers[17] & 3u) == SI5351A_CLK0_DRIVE);
    assert((test_registers[187] & 0x10u) != 0);
    assert((test_registers[44] & 0x70u) == 0);
    assert((test_registers[52] & 0x70u) == 0);
}

static void test_transmitter(void) {
    si5351a_i2c_t clock = {0};
    test_now = 0;
    test_rf_enabled_during_init = false;
    memset(test_registers, 0xff, sizeof(test_registers));
    test_outputs_ever_enabled = 0;
    test_unused_output_powered_up = false;
    assert(si5351a_i2c_configure_output_hz_enabled(&clock, WSPR_BASE_HZ, false));
    assert(!test_rf_enabled_during_init);
    assert(test_outputs_ever_enabled == 0);
    assert(!test_unused_output_powered_up);
    assert_differential_outputs();
    wspr_transmitter_t tx = {0};
    assert(wspr_prepare(&clock, &tx, "K1ABC", "FN30", 10));
    assert(test_registers[3] == 0xffu);
    assert(test_outputs_ever_enabled == 0);
    assert(WSPR_BASE_HZ == (WSPR_VARIANT == 'X' ? 14097115u : 14097150u));
    assert(wspr_start(&clock, &tx, 1000000));
    assert(test_registers[3] == 0xfcu);
    unsigned writes = test_writes;
    test_now = 1682665;
    assert(wspr_poll_transmitter(&clock, &tx));
    assert(tx.symbol == 0 && test_writes == writes);
    test_now = 1682666;
    assert(wspr_poll_transmitter(&clock, &tx));
    assert(tx.symbol == 1 && test_writes == writes + 1);
    for (unsigned symbol = 2; symbol < 162; ++symbol) {
        test_now = 1000000 + wspr_symbol_offset_us(symbol);
        assert(wspr_poll_transmitter(&clock, &tx));
        assert(tx.symbol == symbol && tx.active);
        assert(test_registers[3] == 0xfcu);
        assert_differential_outputs();
        /* Decode the actual I2C divider to verify the current symbol's tone. */
        uint32_t p3 = ((test_registers[47] & 0xf0u) << 12) | (test_registers[42] << 8) | test_registers[43];
        uint32_t p1 = ((test_registers[44] & 3u) << 16) | (test_registers[45] << 8) | test_registers[46];
        uint32_t p2 = ((test_registers[47] & 15u) << 16) | (test_registers[48] << 8) | test_registers[49];
        double divider = (p1 + 512.0 + (double)p2 / p3) / 128.0;
        double hz = SI5351A_PLL_HZ / divider;
        double expected = WSPR_BASE_HZ + tx.symbols[symbol] * 375.0 / 256.0;
        /* The existing 20-bit divider rounding permits about 0.11 Hz error. */
        assert(fabs(hz - expected) < 0.12);
    }
    test_now = 111591999;
    assert(wspr_poll_transmitter(&clock, &tx) && tx.active);
    test_now = 111592000;
    assert(wspr_poll_transmitter(&clock, &tx) && !tx.active);
    assert(test_registers[3] == 0xffu);

    assert(wspr_prepare(&clock, &tx, "K1ABC", "FN30", 10));
    assert(wspr_start(&clock, &tx, test_now));
    test_now += 682666;
    test_fail_write = true;
    assert(!wspr_poll_transmitter(&clock, &tx));
    assert(!tx.active && test_registers[3] == 0xffu);
    assert(!wspr_prepare(&clock, &tx, "BAD", "FN30", 10));
    assert(test_registers[3] == 0xffu);
    /* The direct output helper and WSPR share the differential output pair. */
    assert(si5351a_i2c_configure_output_hz(&clock, WSPR_BASE_HZ));
    assert(test_registers[3] == 0xfcu);
    assert_differential_outputs();
    assert(si5351a_i2c_set_outputs_enabled(&clock, false));
    assert(test_registers[3] == 0xffu);
    assert(test_outputs_ever_enabled == 3u);
    assert(!test_unused_output_powered_up);
}

static void test_transition_logs(void) {
    c90770_gps_monitor_state_t gps = {.quiet = true};
    wspr_gps_log_state_t log = {0};
    log_lines = 0;
    wspr_log_gps_status(&log, &gps, false, 0, 0);
    assert(log_lines == 1 && strstr(last_log, "waiting for data"));
    wspr_log_gps_status(&log, &gps, false, 0, 10000000);
    assert(log_lines == 1);
    wspr_log_gps_status(&log, &gps, true, 10000000, 10000000);
    assert(log_lines == 2 && strstr(last_log, "UART=receiving"));
    parse(&gps, "GPRMC,120000.0,A,4807.038,N,01131.000,E,0,0,050926,,,A", 10000000);
    assert(log_lines == 2); // Quiet parser leaves all logging to the monitor.
    wspr_log_gps_status(&log, &gps, true, 10000000, 10000000);
    assert(log_lines == 3 && strstr(last_log, "fix=valid") && strstr(last_log, "UTC=valid"));
    wspr_log_gps_status(&log, &gps, true, 10000000, 10000100);
    assert(log_lines == 3);
    parse(&gps, "GPGSV,1,1,01,01,45,180,30", 10001000);
    assert(log_lines == 3);
    wspr_log_gps_status(&log, &gps, true, 10001000, 10001000);
    assert(log_lines == 4 && strstr(last_log, "in_view=1 tracked=1"));
    gps.satellites[0].snr = 0;
    wspr_log_gps_status(&log, &gps, true, 10002000, 10002000);
    assert(log_lines == 4); // Progress rate limit.
    gps.utc_captured_at = 20001000;
    wspr_log_gps_status(&log, &gps, true, 20001000, 20001000);
    assert(log_lines == 5 && strstr(last_log, "tracked=0"));
    gps.utc_captured_at = 30001000;
    wspr_log_gps_status(&log, &gps, true, 30001000, 30001000);
    assert(log_lines == 5); // No periodic unchanged summary.
    wspr_log_gps_status(&log, &gps, true, 30001000, 35001000);
    assert(log_lines == 6 && strstr(last_log, "silent") && strstr(last_log, "UTC=unavailable"));
    wspr_log_gps_status(&log, &gps, true, 30001000, 36001000);
    assert(log_lines == 6);
}

static void test_extended_payloads(void) {
    char grid[5];
    uint16_t payloads[WSPR_SEQUENCE_LENGTH];
    /* Every subcell, in both hemispheres and at different fine-cell offsets. */
    const double origins[][2] = {{48, 10}, {-90, -180}, {-35, -72}};
    for (unsigned cell = 0; cell < 3; ++cell) {
        for (unsigned x = 0; x < 15; ++x) {
            for (unsigned y = 0; y < 15; ++y) {
                double lat = origins[cell][0] + (21 + (y + 0.5) / 15) / 180;
                double lon = origins[cell][1] + (136 + (x + 0.5) / 15) / 90;
                assert(wspr_extended_payloads(lat, lon, 123.5, -12, grid, payloads));
                assert(payloads[1] == 136 * 180 + 21 && payloads[2] == 124);
                assert(payloads[3] == (x * 15 + y) * 128 + 68);
                assert(payloads[3] < 32400);
            }
        }
    }
    const double temperatures[] = {-1000, -80, -79.51, -79.5, -0.5, 0.5, 46.49, 46.5, 47, 1000};
    const unsigned codes[] = {0, 0, 0, 1, 80, 81, 126, 127, 127, 127};
    for (unsigned i = 0; i < sizeof(codes) / sizeof(codes[0]); ++i) {
        assert(wspr_extended_payloads(48, 10, 0, temperatures[i], grid, payloads));
        assert(payloads[1] == 0 && payloads[3] == codes[i]);
    }
    assert(wspr_extended_payloads(89.999999, 179.999999, 32767, 100, grid, payloads));
    assert(strcmp(grid, "RR99") == 0 && payloads[1] == 32399 && payloads[3] == 28799);
    assert(!wspr_extended_payloads(48, 10, 0, NAN, grid, payloads));
    assert(!wspr_extended_payloads(48, 10, 0, INFINITY, grid, payloads));
    assert(!wspr_extended_payloads(90, 10, 0, 27, grid, payloads));
}

static void test_telemetry(void) {
    char grid[5];
    uint16_t coarse, fine, alt;
    assert(wspr_location_payloads(48.5, 11.0, 123.5, grid, &coarse, &fine, &alt));
    assert(strcmp(grid, "JN58") == 0 && fine == 90 * 180 + 90 && alt == 124);
    assert(wspr_location_payloads(48, 10, -3, grid, &coarse, &fine, &alt));
    assert(fine == 0 && alt == 0);
    assert(wspr_location_payloads(48.999999, 11.999999, 40000, grid, &coarse, &fine, &alt));
    assert(fine == 32399 && alt == 32767);
    assert(wspr_location_payloads(49, 12, 123.49, grid, &coarse, &fine, &alt));
    assert(strcmp(grid, "JN69") == 0 && fine == 0 && alt == 123);
    assert(wspr_location_payloads(-89.5, -179, 0, grid, &coarse, &fine, &alt));
    assert(strcmp(grid, "AA00") == 0 && fine == 16290);
    assert(!wspr_location_payloads(90, 0, 0, grid, &coarse, &fine, &alt));
    assert(!wspr_location_payloads(0, 0, NAN, grid, &coarse, &fine, &alt));
    uint32_t n1, n2, standard1, standard2;
    uint8_t symbols[162], standard[162];
    assert(wspr_grid_payload("FN30", &coarse));
    assert(wspr_pack_message("K1ABC", "FN30", 10, &standard1, &standard2));
    assert(wspr_pack_payload("K1ABC", coarse, 10, &n1, &n2));
    assert(n1 == standard1 && n2 == standard2);
    assert(wspr_encode("K1ABC", "FN30", 10, standard));
    assert(wspr_encode_payload("K1ABC", coarse, 10, symbols));
    assert(memcmp(symbols, standard, sizeof(symbols)) == 0);
    assert(wspr_pack_payload(WSPR_CALLSIGN_ALT, 32767, 10, &n1, &n2));
    assert((n2 >> 7) == 32767 && (n2 & 127) == 74);
    assert(!wspr_pack_payload(WSPR_CALLSIGN_ALT, 32768, 10, &n1, &n2));

    c90770_gps_monitor_state_t gps = {.quiet = true};
    wspr_beacon_schedule_t schedule = {.grid = WSPR_FALLBACK_GRID};
    parse(&gps, "GPGGA,120000,4830.000,N,01100.000,E,1,08,1,123.5,M,0,M,,", 0);
    /* RMC coordinates deliberately differ; the telemetry must use GGA's fix. */
    parse(&gps, "GPRMC,120000,A,4900.000,N,01200.000,E,0,0,050926,,,A", 0);
    assert(wspr_beacon_use_gps(&schedule, &gps, 0));
    assert(schedule.gps_mode);
    assert(!wspr_beacon_should_start(&schedule, false, true, 0));
    const char *call;
    uint16_t payload;
    assert(wspr_beacon_message(&schedule, &gps, 1000000, &call, &payload));
    assert(test_adc_channel == ADC_TEMPERATURE_CHANNEL_NUM && test_adc_reads == 17);
    assert(strcmp(call, WSPR_CALLSIGN) == 0 && strcmp(schedule.snapshot_grid, "JN58") == 0);
    wspr_beacon_did_start(&schedule, 1000000);
    gps.have_coordinates = false;
    gps.fix_altitude = 999;
    assert(wspr_beacon_message(&schedule, &gps, 121000000, &call, &payload));
    assert(strcmp(call, WSPR_CALLSIGN_FINE) == 0 && payload == 16290);
    wspr_beacon_did_start(&schedule, 121000000);
    assert(wspr_beacon_message(&schedule, &gps, 241000000, &call, &payload));
    assert(strcmp(call, WSPR_CALLSIGN_ALT) == 0 && payload == 124);
    wspr_beacon_did_start(&schedule, 241000000);
    unsigned reads = test_adc_reads;
    test_adc_sample = 1000u; // Change the sensor after the original snapshot.
    assert(wspr_beacon_message(&schedule, &gps, 361000000, &call, &payload));
    assert(strcmp(call, WSPR_CALLSIGN_TEMP) == 0 && payload == 107u);
    assert(test_adc_reads == reads); // Fourth frame must not resample temperature.
    wspr_beacon_did_start(&schedule, 361000000);
    assert(!wspr_beacon_message(&schedule, &gps, 481000000, &call, &payload));
    assert(test_adc_reads == reads); // Nor may a skipped new sequence sample it.
    assert(schedule.phase == 0 && schedule.next_start == 601000000);
    assert(!wspr_beacon_should_start(&schedule, false, true, 482000000));
    parse(&gps, "GPRMC,120600,A,4900.000,N,01200.000,E,0,0,050926,,,A", 482000000);
    assert(!wspr_gps_fix_fresh(&gps, 482000000)); // Fresh RMC, stale GGA.
    parse(&gps, "GPGGA,120600,4900.000,N,01200.000,E,1,08,1,456,M,0,M,,", 482000000);
    assert(wspr_beacon_use_gps(&schedule, &gps, 482000000));
    assert(wspr_beacon_message(&schedule, &gps, 483000000, &call, &payload));
    assert(strcmp(schedule.snapshot_grid, "JN69") == 0 && schedule.payloads[2] == 456);
    assert(test_adc_reads == reads + 17u && schedule.payloads[3] == 49u);
    parse(&gps, "GPGGA,120600,4900.000,N,01200.000,E,1,08,1,nan,M,0,M,,", 482000000);
    assert(!gps.have_complete_fix && !gps.have_altitude);
    parse(&gps, "GPGGA,120600,4900.000,N,01200.000,E,1,08,1,bad,M,0,M,,", 482000000);
    assert(!gps.have_complete_fix);
}

static void test_gps_diagnostics(void) {
    gps_diagnostics_t diag = {0};
    char hex[97];
    gps_diagnostics_hex(&diag, hex);
    assert(strcmp(hex, "") == 0);
    gps_diagnostics_record(&diag, 0xf00u | 'A', 1000);
    assert(diag.bytes == 1 && diag.framing == 1 && diag.parity == 1);
    assert(diag.breaks == 1 && diag.overruns == 1 && diag.last_byte == 1000);
    gps_diagnostics_hex(&diag, hex);
    assert(strcmp(hex, "41 ") == 0);
    for (unsigned i = 0; i < 40u; ++i) gps_diagnostics_record(&diag, i, 2000 + i);
    gps_diagnostics_hex(&diag, hex);
    assert(diag.bytes == 41 && diag.count == 32 && diag.framing == 1);
    assert(strlen(hex) == 96 && strncmp(hex, "08 09 0A ", 9) == 0);
    assert(strcmp(hex + 87, "25 26 27 ") == 0);
}

static bool led_on;
static unsigned led_edges;
static void record_led(bool on) {
    assert(led_on != on);
    led_on = on;
    ++led_edges;
}

static void test_status_led(void) {
    wspr_led_state_t led = {0};
    wspr_update_led(&led, false, false, 0, record_led);
    wspr_update_led(&led, false, false, 3999999, record_led);
    assert(!led_on && led_edges == 0);
    wspr_update_led(&led, false, false, 4000000, record_led);
    assert(led_on && led_edges == 1);
    wspr_update_led(&led, false, false, 4049999, record_led);
    assert(led_on && led_edges == 1);
    wspr_update_led(&led, false, false, 4050000, record_led);
    assert(!led_on && led_edges == 2);
    wspr_update_led(&led, false, false, 8000000, record_led);
    assert(led_on && led_edges == 3);
    // A mode change ends an active pulse and starts a fresh interval.
    wspr_update_led(&led, true, false, 8010000, record_led);
    assert(!led_on && led_edges == 4);
    wspr_update_led(&led, true, false, 16009999, record_led);
    assert(!led_on);
    wspr_update_led(&led, true, false, 16010000, record_led);
    assert(led_on && led_edges == 5);
    wspr_update_led(&led, true, true, 16020000, record_led);
    assert(!led_on && led_edges == 6);
    // Remain dark throughout RF, regardless of GPS status or elapsed time.
    wspr_update_led(&led, false, true, 31019999, record_led);
    assert(!led_on);
    wspr_update_led(&led, false, true, 31020000, record_led);
    assert(!led_on && led_edges == 6);
    wspr_update_led(&led, false, true, 31070000, record_led);
    assert(!led_on && led_edges == 6);
    // Returning to no-fix idle restores four seconds, with no catch-up pulses.
    wspr_update_led(&led, false, false, 32000000, record_led);
    wspr_update_led(&led, false, false, 35999999, record_led);
    assert(!led_on && led_edges == 6);
    wspr_update_led(&led, false, false, 36000000, record_led);
    assert(led_on && led_edges == 7);
    wspr_update_led(&led, false, false, 100000000, record_led);
    assert(!led_on && led_edges == 8);
    wspr_update_led(&led, false, false, 100000001, NULL);
    assert(!led_on && led_edges == 8);
}

int main(void) {
    wspr_temperature_init();
    assert(test_adc_initialized && test_temp_enabled);
    test_gps_diagnostics();
    test_extended_payloads();
    test_telemetry();
    test_stream();
    test_gps_and_schedule();
    test_transmitter();
    test_transition_logs();
    test_status_led();
    puts("WSPR regression checks passed");
    return 0;
}
