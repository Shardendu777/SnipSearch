"""Start TextLens in its own Windows desktop window."""

from __future__ import annotations

import http.client
import logging
import threading
import time
import ctypes
import webview

from server import DATA_DIR, Handler, TextLensHTTPServer, cleanup_folder_photo_copies, connect_db


class DesktopBridge:
    def choose_screenshot_folder(self):
        """Ask Windows which folder TextLens may read for screenshots."""
        selected = webview.windows[0].create_file_dialog(webview.FOLDER_DIALOG, allow_multiple=False)
        return selected[0] if selected else None


def show_error(message: str) -> None:
    ctypes.windll.user32.MessageBoxW(None, message, "TextLens", 0x10)


def main() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(filename=str(DATA_DIR / "textlens.log"), level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")
    connect_db().close()
    cleanup_folder_photo_copies()
    try:
        http_server = TextLensHTTPServer(("127.0.0.1", 0), Handler)
    except OSError as error:
        show_error(f"TextLens could not start its private local service.\n\n{error}")
        return

    address, port = http_server.server_address[:2]
    url = f"http://{address}:{port}"

    def run_server() -> None:
        try:
            http_server.serve_forever()
        except Exception:
            logging.exception("Local service stopped unexpectedly")

    threading.Thread(target=run_server, name="TextLens local service", daemon=True).start()
    logging.info("Local service starting at %s", url)

    try:
        last_error: Exception | None = None
        for _ in range(40):
            try:
                connection = http.client.HTTPConnection(address, port, timeout=1.0)
                connection.request("GET", "/", headers={"Connection": "close"})
                response = connection.getresponse()
                response.read(1)
                connection.close()
                if response.status != 200:
                    raise OSError(f"Local page returned HTTP {response.status}.")
                last_error = None
                break
            except Exception as error:
                last_error = error
                time.sleep(0.15)

        if last_error:
            logging.error("Local page did not become ready: %s", last_error)
            show_error(f"TextLens could not open its local library.\n\n{last_error}\n\nSee data\\textlens.log for details.")
            return

        logging.info("Opening TextLens in its own desktop window")
        webview.create_window(
            "TextLens — Your private photo library",
            url,
            width=1240,
            height=800,
            resizable=False,
            js_api=DesktopBridge(),
        )
        webview.start(gui="edgechromium")
    except Exception as error:
        logging.exception("Desktop window could not be opened")
        show_error(
            "TextLens could not open its desktop window.\n\n"
            f"{error}\n\n"
            "Install the Microsoft Edge WebView2 Runtime, then reopen TextLens."
        )
    finally:
        http_server.shutdown()
        http_server.server_close()


if __name__ == "__main__":
    main()
