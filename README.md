# PoGm

An offline media library that runs from a USB stick. It scans, shows, tags and searches photos and videos.
Qwen, an AI that runs on the computer itself, reads what is in them.

## Use

Needs Node 24.15 or newer. Videos, HEIC and BMP also need `ffmpeg` and `ffprobe`, either on the PATH or in
`runtime/<platform>-<arch>/`, for example `runtime/win32-x64/`.

    npm install
    npm start

The download does not include Qwen, because it is too large for GitHub. PoGm works without it, only searching for what is inside photos does not.
See "Reading photos with Qwen" to add it.

Or double-click `Start-Windows.bat` or `Start-Mac.command`, or run `sh start-linux.sh`. Each uses the Node in
`runtime/<platform>-<arch>/` if there is one, else the installed Node. The gallery opens in your browser.
Click the power button at the top right, or close the black window, before you eject the stick.

Scan a folder again to pick up changes. You can stop a scan at any time: the next one continues.
`npm run scan -- "D:\Photos"` scans without the gallery. `npm test` runs the tests.

## Put it on a USB stick (Windows)

    node app/tools/usb.js        lists your drives
    node app/tools/usb.js E      copies PoGm to E:\PoGm

This includes Qwen, and the Node and ffmpeg of this computer, so the stick also works on Windows PCs without them. It only writes to the
`PoGm` folder, and refuses FAT32 drives and the Windows drive. Run it again to update the stick: your library in
`PoGm\data` stays. To remove PoGm, delete the `PoGm` folder. macOS and Linux still need Node installed, and `npm install` run there.

You can also copy the `PoGm` folder from one stick to another like any folder. Quit PoGm first. The library goes along, so PoGm asks at its first start
on the new drive whether to keep it or to start empty. "Reset PoGm" at the bottom of the theme panel empties it at any time. Both delete the photo list,
thumbnails, tags, collections, Qwen's texts and settings, never the photo files. To give away a copy that was never opened, delete its `data` folder.

## Reading photos with Qwen

Press "Read photos" in the sidebar. Qwen looks at every new photo, and at three moments of every video, and saves a short description,
the people, the things and the readable words. Search then looks through that text, so searching needs no AI and is quick on any computer.
Similar words count too: "human" finds a runner, "vehicle" finds a sedan. The list is in `app/server/words.js`.

Reading also fills "Found by Qwen" in the sidebar: about 20 fixed tags such as #human, #cat, #car and #food. They are separate from your own tags.
Qwen can be wrong. To remove one, open the photo, or select several, and press #. It stays removed, also if the photo is read again.
The lists are in `app/server/found.js`. After a change there, raise `VERSION`, and PoGm makes the tags again without reading the photos.

To add Qwen on Windows (2.8 GB), download these and give them these names:

| Download | Save as |
|---|---|
| `Qwen3.5-2B-Q4_K_M.gguf` from [unsloth/Qwen3.5-2B-GGUF](https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/tree/main) | `models/qwen3.5-2b/model.gguf` |
| `mmproj-F16.gguf` from the same page | `models/qwen3.5-2b/mmproj.gguf` |
| `Qwen3.5-0.8B-Q4_K_M.gguf` from [unsloth/Qwen3.5-0.8B-GGUF](https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/tree/main) | `models/qwen3.5-0.8b/model.gguf` |
| `mmproj-F16.gguf` from the same page | `models/qwen3.5-0.8b/mmproj.gguf` |
| `llama-b13263-bin-win-vulkan-x64.zip` from [llama.cpp b13263](https://github.com/ggml-org/llama.cpp/releases/tag/b13263) | unpack into `runtime/win32-x64/llama/` |

One of the two models is enough.

- Automatic uses the 2B model if there is a graphics card and 8 GB of memory, else the 0.8B model. It also changes to 0.8B if a photo takes over 15 s.
- "Best" also reads photos again that the 0.8B model read before.
- Measured on a Core i5-9600: 2B on a GTX 1660 about 4 s a photo, 0.8B without graphics card 10 s and 1.5 GB of memory, 2B without 24 s and 3 GB.
- You can stop at any time. Every answer is saved at once. Nothing is sent to the internet.
- Qwen makes mistakes. Use tags for what must be right.

## Ask Qwen

Press "Ask Qwen" next to the search bar, or Q, and write what you want, such as "select all pictures from March 2022", "delete all screenshots from May",
"put the photos from Japan into Holiday" or "show me dogs". Qwen can go to a month, search, and select, tag, collect or delete photos.

- Qwen only turns your sentence into a request. PoGm then says how many photos it means, and does nothing until you agree.
- To tag photos that you picked yourself, select them and write "tag the selected photos as best".
- It refuses to delete everything. Name a month, a place, or what is in the photos.
- What is in a photo ("dogs") only works for photos that Qwen has read. Months, places and screenshots always work.
- It closes by itself after five minutes, and does not run while Qwen reads photos. It understands English best.

## Google Photos backup

Get your backup from [Google Takeout](https://takeout.google.com), unpack every ZIP file, and add the folder that holds all of them. PoGm then

- uses the dates from Google's JSON files, for photos without a date of their own and for dates you corrected in Google Photos,
- uses Google's locations, so you can search for places,
- makes a collection of each album, once. Albums with the same name, such as "Untitled", go into one collection that you can unfold,
  and show the day of their first photo instead. You can rename, move or delete them, and a later scan respects that,
- shows a photo once if it is in a year folder and in albums, see below.

It does not matter if Windows unpacked each ZIP into a folder of its own, or if you add a ZIP later: scan again.
PoGm does not use Google's descriptions, faces and favorites. Photos in the Archive and Trash folders of the backup also show up.

## Duplicates

After a scan PoGm tells you about exact copies, for example of a photo from your phone and from Google. Until you delete them, "All" shows them right after the photo, marked "Copy" with their folder. Tags, collections and searches show each photo once.

- "Delete" removes the extra files and keeps one of each. "Later" leaves a button next to "Ask Qwen".
- "Show" lists each day in its own row, with all files of each photo and the folder each one is in. The one marked "Stays" is kept, the ones marked "Copy" can go. All copies start selected: deselect the ones you want to keep, then click Delete.
- To choose another file, select it and click "Keep". It is shown from now on, with the tags. Keep two files of the same photo and both stay.
- Before it deletes a file, PoGm compares every byte with the one that stays. Tags and collections stay.
- Google's "Storage saver" makes photos smaller. PoGm hides the smaller one if name, day and look match, and shows the larger one with its tags. It never offers to delete these, because they are not the same file.
- Copies on another drive are a backup. PoGm leaves them alone.
- After you delete the copies in Google's album folders, the collections stay. But after "Reset PoGm" it cannot make those collections again.

## Moving to a larger drive

1. Quit PoGm. Copy the `PoGm` folder and your photo folders to the new drive, into the same places as before.
2. Start PoGm on the new drive. It asks "Did you move your library here?". Press "Yes, use this drive".

Tags, collections and what Qwen read stay. Keep the old drive until you have looked at the new one.

## Tags, collections, colors and search

- Tags and collections live only in `data/library.db`. Tagging and sorting never changes, moves or copies a photo.
- A collection can hold other collections, and shows their photos too. The arrow next to it unfolds it.
- To move everything from one collection into another, drag it there, or use the three dots next to it. This never moves files on the drive.
- Each month has one box with its screenshots. Click it to open them, Esc to go back. PoGm knows them by their name or folder, and PNG files named `IMG_1234` are from an iPhone.
  Selecting a row or everything leaves the box out. It has its own check.
- Search finds places too: a country, state or town, such as "America", "Germany", "Alaska" or "Tokyo". This needs a location in the photo or in Google's JSON file. Very near a border it can pick the wrong country.
  If your library is from an older version, scan the folder of your Google backup once more.
- Delete removes the real file from the drive, for good. USB sticks have no Recycle Bin. Copies of it that PoGm hides are deleted too.
- The eye next to a folder hides its photos from the library, search, tags and collections. Click the folder's name to still open it. Nothing is deleted.
- Filters combine: every tag, color, folder, collection and name must match.
- Search takes words for what is in a picture, places, `#tag`, color names such as `salmon`, hex codes such as `#3b78d8`, and file and folder names.
- The gear next to Tags renames or deletes a tag everywhere. Renaming to an existing tag merges the two.
- Colors are read per picture, also in shadow: an orange coat in a dark room still counts as orange.
- If you move or rename a file inside a scanned folder, its tags and collections follow at the next scan.

## Keys

| Key | Action |
|---|---|
| Ctrl+K or / | Search |
| Q | Ask Qwen |
| # | Edit tags of the selection, or of the photo in focus |
| C | Add to a collection |
| X, Ctrl+click, Shift+click, Ctrl+A | Select one, one, a range, all |
| R | Select the whole row |
| Delete | Delete the selection, or the photo in focus, from the drive. Asks first |
| Arrows or H J K L | Move |
| Enter, Esc | Open, close. Esc also clears the selection, and leaves a screenshots box |
| I | Details in the viewer |
| Space | Play or pause a video |
| < > | Slower or faster video, from 0.25 to 3 times |
| 1 2 3 | All, photos, videos |
| + - | Tile size |
| T, Shift+T | Customize theme, next theme |
| [ | Sidebar |
| Home, End | Newest, oldest |

## Make a theme

Copy a file in `app/themes/`, change the name on its first line and its tokens, then reload the page. The app finds it by itself.

## Files

| File | Job |
|---|---|
| `app/server/db.js` | Database tables and transactions |
| `app/server/volume.js` | Recognises a drive when its letter or the computer changes |
| `app/server/media.js` | Reads one file: size, date, EXIF, thumbnail |
| `app/server/google.js` | Dates, albums and double photos of a Google Photos backup |
| `app/server/places.js` | Finds the country, region and town of a position, in `places.gz` |
| `app/server/copies.js` | Finds photos that a drive holds several times, and shows one |
| `app/server/move.js` | Switches a library to the drive it was moved to |
| `app/server/remove.js` | The only code that deletes your files: chosen photos, and exact duplicates |
| `app/server/server.js` | Local web server: pages, thumbnails, originals, scans |
| `app/server/color.js` | Finds the main colors of a picture and compares colors |
| `app/server/organize.js` | Tags, collections and filters |
| `app/server/qwen.js` | Starts Qwen and asks it about a picture |
| `app/server/read-worker.js` | Goes through the unread pictures, in its own process |
| `app/server/found.js` | Makes the tags of "Found by Qwen" from what Qwen saw |
| `app/server/ask-worker.js` | Holds Qwen for "Ask Qwen", in its own process |
| `app/server/words.js` | Saves and searches what Qwen saw |
| `app/tools/places.js` | Makes `places.gz` from the files of geonames.org |
| `app/tools/usb.js` | Copies PoGm to a USB stick |
| `app/ui/` | The gallery page. `grid.js` timeline, `viewer.js`, `palette.js` search, `organize.js` tags and collections, `helper.js` Ask Qwen, `places.js` place names, `theme.js` |
| `app/themes/` | One CSS file per theme |
| `app/server/scan.js` | Walks a folder, finds changes, writes in batches. Also the command line |
| `data/library.db` | The library. Back this up |
| `data/settings.json` | Theme and view choices |
| `data/thumbs.db` | Thumbnails. Safe to delete, the next scan rebuilds them |

## Rules the code keeps

- Original files are only read. The one exception is `remove.js`, which deletes what the user selected, after asking. It skips a file that changed since the last scan.
- A file that disappears is marked `missing`. Its row stays, so its tags and collections survive.
- A folder that cannot be opened, or a drive that is unplugged, never marks files as missing.
- Qwen never changes anything itself. What it suggests goes through the same questions and requests as the buttons.
- Only the browser opened by the start file can reach the gallery, and the page cannot load anything from the internet.
- Photos are not kept in the browser cache.
- `taken` is the clock time of the camera, stored as if it were UTC. Format it as UTC when showing it.

## Not supported yet

- Camera RAW files are ignored.
- You cannot skip ahead in videos that need converting, such as AVI and WMV.
- A scanned folder cannot be removed from the library yet.

## License

[MIT](LICENSE). Qwen, llama.cpp, ffmpeg and Node are separate programs with their own licenses.
The list of places comes from [GeoNames](https://www.geonames.org), under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). PoGm shortens it.
