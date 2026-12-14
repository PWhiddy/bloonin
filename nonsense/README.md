# 3D flight tracker

From the repository root, start the [flight viewer](flight/README.md) with Python's built-in server.

```sh
python -m http.server 8765 --bind 127.0.0.1 --directory nonsense/flight/public
```

Open [the live tracker](http://127.0.0.1:8765/) or [offline replay](http://127.0.0.1:8765/?offline). Press **Ctrl+C** to stop the server.

The [probe](../models/v1_probe/README.md) and [full flight assembly](../models/v1_flight/README.md) folders contain the editable models, GLB exports, textures and renders.
