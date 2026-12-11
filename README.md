# Attic

Store your photos and videos in your own Telegram account, encrypted on your computer before upload. Watch them in a browser or download them back.

## What you need

- [Bun](https://bun.sh)
- A Telegram account
- An `api_id` and `api_hash`, which you get for free at [my.telegram.org](https://my.telegram.org) under "API development tools"

## Getting started

```
bun install
bun run attic login
bun run attic init
```

`login` asks for your api_id, api_hash, phone number and the code Telegram sends you. `init` creates your vault and asks you to pick a passphrase.

**Write the passphrase down somewhere safe.** It isn't stored anywhere, and if you lose it your files can't be opened again. Nobody can reset it for you.

## Everyday use

```
bun run attic put "Goa 2024"        upload a folder (or single files)
bun run attic ls                    see what's in there
bun run attic get IMG_0910.MOV      download one back
bun run attic --help                everything else
```

Uploads and downloads pick up where they left off if your internet drops or you close the window.

## Watching in a browser

Create `web/.env.local` with your two values:

```
VITE_API_ID=12345
VITE_API_HASH=your_api_hash
```

Then run `bun run web` and open http://localhost:5173. Sign in with Telegram once, enter your passphrase, and pick something to watch.

## Putting it online

The web app is a static site, so any static host works. On Cloudflare Pages, connect this repo and use:

- Build command: `bun install --frozen-lockfile && bun run --cwd web build`
- Output directory: `web/dist`
- Environment variables: `VITE_API_ID`, `VITE_API_HASH`, and `BUN_VERSION` = `1.4.5`

Give it a site of its own (like `something.pages.dev`), not a folder on a domain shared with other sites, because your Telegram sign-in is stored per site.

## Sharing

`bun run attic share add @username` lets someone else view your vault. Send them the passphrase yourself, in person or over a call. `share rm` takes it away again.

## Good to know

- Videos from iPhones (HEVC) play in Safari, and in Chrome or Edge on most newer computers. If one won't play, download it instead.
- Keep another copy of anything you can't afford to lose.
- Works on Mac, Windows and Linux.

## If something goes wrong

- **"vault not found"**: you're signed in to a different Telegram account than the one you ran `init` with. Run `bun run attic login` again with the right one.
- **Upload or download stopped**: run the same command again. It carries on from where it stopped.
- **A video won't play in the browser**: your browser can't play that format. Use the download button and open it on your computer.
- **Web page says "Something went wrong"**: reload the page. If it keeps happening, press F12 and look at the Console for the error.
- **Forgot the passphrase**: there's no way back, sorry. That's the price of nobody else being able to open your files.
- **Telegram says "too many tries" or "FLOOD"**: wait a few minutes and try again.
