# Comic Shelf

An offline comic reader that installs to an iPad home screen.

- Import your own DRM-free fixed-layout comic EPUBs. They're copied into the app's private storage on the device and never uploaded anywhere.
- An optional catalog file (JSON) adds years, character groups, storylines and descriptions. Each of these becomes a way to browse: Timeline, Characters and Storylines. Every entry links to the same imported issues.
- The reader shows one page per swipe, continues into the next issue, follows storylines across collections, and remembers where you left off.

This repository contains only the app. It has no comics and no catalog data.

## Install on iPad

1. Open the app's GitHub Pages address in Safari.
2. Tap Share → Add to Home Screen.
3. Open it from the home screen and follow the setup screen. You can add more later in Saved → Manage library → Import files.

If the catalog has a `setup.parts` list (`[["<epub name>", <bytes>], …]` per folder), setup goes folder by folder, shows progress, skips what's already there and carries on after an interruption.

After the first load it works with no connection.

## Catalog format

```json
{
  "title": "My Library",
  "characters": ["Spider-Man", "X-Men"],
  "collections": {
    "<epub file name without .epub>": {"years": "2016", "start": 2016, "characters": ["X-Men"], "description": "…"}
  },
  "storylines": [
    {"name": "…", "description": "…", "items": [{"book": "<epub name>", "from": "<chapter label>", "to": "<chapter label>"}]}
  ]
}
```
