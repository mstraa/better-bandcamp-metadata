# Better Bandcamp Metadata

Chrome extension that adds useful release metadata to Bandcamp album lists.

It fetches each linked release page and shows:

- track count
- price
- available media such as digital, CD, and vinyl
- release date

## Supported Pages

The extension targets Bandcamp release list pages, including:

- `https://artist.bandcamp.com/music`
- artist homepages that expose the same Bandcamp release grid
- custom-domain Bandcamp sites that use the same markup

## Installation

1. Open `chrome://extensions`
2. Enable `Developer mode`
3. Click `Load unpacked`
4. Select this project folder

## How It Works

- The content script detects Bandcamp release tiles on list pages.
- It fetches the linked `/album/...` or `/track/...` page for each release.
- It parses Bandcamp's embedded structured data and release metadata.
- It renders a cleaner metadata view without scraping fragile visible text.

## Files

- `manifest.json`: Manifest V3 extension definition
- `content.js`: Bandcamp detection, fetch, parsing, and rendering logic
- `styles.css`: presentation for the injected metadata view

## Version

Current release: `1.0.1`
