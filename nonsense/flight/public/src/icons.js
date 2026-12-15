const paths = {
  sunrise: 'M2 20h20M6 17a6 6 0 0 1 12 0M12 8V1m-3 3 3-3 3 3M3 9l2 2m16-2-2 2M1 16h2m18 0h2',
  sunset: 'M2 20h20M6 17a6 6 0 0 1 12 0M12 1v7m-3-3 3 3 3-3M3 9l2 2m16-2-2 2M1 16h2m18 0h2',
  alt: 'M2 19l7-13 5 8 3-5 5 10H2ZM6.5 11l3 1.7 2-1.9',
  speed: 'M4 19a10 10 0 1 1 16 0M12 15l5-7M5 13h1m12 0h1M12 5v1',
  pin: 'M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  path: 'M7 18h10a3 3 0 1 0 0-6H7a3 3 0 1 1 0-6h10M7 18a2.3 2.3 0 1 1-4.6 0 2.3 2.3 0 1 1 4.6 0ZM21.6 6A2.3 2.3 0 1 1 17 6a2.3 2.3 0 1 1 4.6 0Z',
  settings:
    'M3 6h5m4 0h9M3 12h10m4 0h4M3 18h3m4 0h11M12 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0m5 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0m-7 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0',
  signal:
    'M12 14a2 2 0 1 1 0-4 2 2 0 0 1 0 4M7.7 7.7a6 6 0 0 0 0 8.6m8.6 0a6 6 0 0 0 0-8.6M5 5a10 10 0 0 0 0 14m14 0a10 10 0 0 0 0-14',
  plus: 'M4 12h16M12 4v16',
  minus: 'M4 12h16',
  close: 'M5 5l14 14M5 19L19 5',
  down: 'M6 9l6 6 6-6',
  full: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
  target: 'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M12 2v5m0 10v5M2 12h5m10 0h5M12 12h.01',
  probe: 'M9 7h6v10H9zM2 9h7v6H2zm13 0h7v6h-7M12 3v4m0 10v4',
  balloon: 'M19 9a7 7 0 0 0-14 0c0 4 5 9 5 9h4s5-5 5-9M11 21h2M9 8q0-2 2-2',
  rig: 'M8 6a4 4 0 1 0 8 0 4 4 0 1 0-8 0M12 10v5m-5 1h10m-5 0v6',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2a15 15 0 0 0 0 20 15 15 0 0 0 0-20',
  play: 'M7 4l13 8-13 8z',
  pause: 'M6 5h4v14H6zm8 0h4v14h-4z',
};
export function icon(name) {
  return (
    '<svg aria-hidden="true" viewBox="0 0 24 24" fill="' +
    (['play', 'pause'].includes(name) ? 'currentColor' : 'none') +
    '" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7"><path d="' +
    paths[name] +
    '"/></svg>'
  );
}
document.querySelectorAll('[data-icon]').forEach((el) => (el.innerHTML = icon(el.dataset.icon)));
