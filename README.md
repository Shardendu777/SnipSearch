# SnipSearch

TextLens is a local photo and screenshot library. Choose a profile name, upload an image, and TextLens reads its visible text with OCR. Search by a word or sentence to find images saved to that profile on this PC.

## Run it on Windows

Double-click `TextLens.exe` to open the app in its own desktop window. The local service runs only while the app is open. TextLens stores profile names, manually uploaded photos, and searchable OCR text in the `data/` folder next to the executable, so keep that folder with the `.exe`.

The OCR engine, English model, and app styles are bundled with the executable, so photo upload and text search work offline. No photos are sent to the internet.

## Run from source

1. Open Command Prompt.
2. Run `cd /d "D:\ocr project"`.
3. Install the `pywebview` Python package.
4. Run `python launcher.py` (or `py launcher.py`) to open the desktop window. For server-only development, run `python server.py` and visit [http://localhost:8000](http://localhost:8000).

Manually uploaded photos and the searchable index are stored in the `data/` folder on the server. Selected folder photos are read directly from their original location. Set the `PORT` environment variable to change the listening port.

## Profiles and privacy

- A profile is selected by a name (3–24 letters, numbers, or underscores). Each profile's photos are stored separately on this PC.
- A profile name is not a password. Anyone with access to this Windows account who knows or enters a profile name can open that profile. Use Windows account security to protect local files.
- Every search, upload, and original image request is scoped to the selected profile on the local service.
- Text extraction runs in the app's embedded web view. Manually uploaded images are saved in the local `data/` folder. Screenshots from an authorized folder are read in place and are not copied; their searchable text is stored in `data/`.
- In Settings, you can choose a screenshot folder. The first scan indexes all supported images; later library opens only add new images and retry unfinished OCR. While photos are being read, Stop cancels the scan, turns off access, and removes that folder's photos from the gallery. When reading is idle, you can turn access off; this also removes that folder's photos. If you skip or deny folder access, manual uploads continue to work as before.
- Folder scans read supported images up to 15 MB in place and skip files already indexed from that folder. TextLens does not watch the folder continuously.
- Photos from an older version that have no assigned profile are not shown in profile libraries.
- TextLens does not upload photos or profile data to Vercel or another server. Keep a backup of the `data/` folder if you want to preserve your local photo library.

JPG, PNG, WebP, and GIF images up to 15 MB are supported.
