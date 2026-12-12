# Attic

Store your photos and videos in your own Telegram account, encrypted on your computer before upload. Watch them in a browser or download them back.

Works on Mac, Windows and Linux.

## 1. Install the tools (once per computer)

**Git** (optional: only needed for option A in step 2):
- Mac: open Terminal and run `git --version`. If it isn't installed, macOS offers to install it.
- Windows: open PowerShell and run `winget install --id Git.Git -e` (a large install, several minutes)
- Linux: `sudo apt install git` (Ubuntu / Debian), `sudo dnf install git` (Fedora), `sudo pacman -S git` (Arch)

**Bun**, which runs Attic:
- Mac / Linux, in Terminal: `curl -fsSL https://bun.sh/install | bash`
- Windows, in PowerShell: `powershell -c "irm bun.sh/install.ps1 | iex"`

**ffmpeg** (optional: only needed to upload old video formats, see step 6):
- Mac: `brew install ffmpeg`
- Windows: `winget install Gyan.FFmpeg`
- Linux: `sudo apt install ffmpeg`, `sudo dnf install ffmpeg` or `sudo pacman -S ffmpeg`

On Linux, Bun's installer and option B below need `unzip`: `sudo apt install unzip`, `sudo dnf install unzip` or `sudo pacman -S unzip`.

Close the terminal and open a new one afterwards, so it finds `git`, `bun` and `ffmpeg`.

## 2. Download Attic (once per computer)

**Option A, with Git** (easy updates later):
```
git clone https://github.com/Ananthasai451/attic
cd attic
bun install
```
To update later: `git pull`, then `bun install`.

**Option B, without Git** (download a zip):

Windows, in PowerShell:
```powershell
irm https://github.com/Ananthasai451/attic/archive/refs/heads/main.zip -OutFile attic.zip
Expand-Archive attic.zip .
Rename-Item attic-main attic
cd attic
bun install
```

Mac / Linux, in Terminal:
```
curl -L -o attic.zip https://github.com/Ananthasai451/attic/archive/refs/heads/main.zip
unzip attic.zip && mv attic-main attic
cd attic
bun install
```
To update later: download the zip again into a fresh folder. Your sign-in and settings are stored outside this folder, so nothing is lost.

Every command below is run from inside this `attic` folder. Next time you open a terminal, go back into it first: `cd attic`.

## 3. Get your Telegram API keys (once)

1. Go to [my.telegram.org](https://my.telegram.org) and log in with your phone number.
2. Open **API development tools** and create an app. Any name works.
3. Keep the page open: you need the **api_id** (a number) and **api_hash** (a long code) in the next step.

## 4. Sign in to Telegram (once per computer)

```
bun run attic login
```

It asks for your api_id, api_hash, your phone number (with country code, like `+91…`), the code Telegram sends to your Telegram app, and your Telegram password if you set one.

## 5. Create your vault (only once, ever)

Skip this step if you already created a vault on another computer. Your vault lives in Telegram, so every computer you sign in on sees it.

```
bun run attic init
```

It creates two private channels in your Telegram and asks you to choose a **passphrase** (at least 12 characters).

**Save the passphrase in a password manager.** It isn't stored anywhere. If you lose it, your files can never be opened again, and nobody can reset it.

If it says Telegram is limiting you ("FLOOD"), wait a few hours and run it again. It carries on where it stopped.

## 6. Upload

```
bun run attic put "C:\Users\you\Videos\Goa 2024"
```

Give it a folder (everything inside it, including subfolders) or single files. On Mac a path looks like `"/Users/you/Movies/Goa 2024"`. Tip: drag the folder onto the terminal window to paste its path.

**Choosing where it goes in Attic:**
- A folder keeps its own name: the example above is stored as `Goa 2024/…`.
- To put files inside a folder, add `--folder`. Attic creates it if needed:
  ```
  bun run attic put "C:\Users\you\Videos\beach.mp4" --folder "Goa 2024"
  ```
  stores `Goa 2024/beach.mp4`. Use `/` for folders inside folders: `--folder "Trips/Goa 2024"`.
- To give a single file a different name in Attic, add `--name` (your file on the computer stays as it is):
  ```
  bun run attic put "C:\Users\you\Videos\VID_20240512_183012.mp4" --name "party.mp4" --folder "Family/2024"
  ```
  stores `Family/2024/party.mp4`.
- To move a file later without uploading again: `bun run attic mv "Goa 2024/beach.mp4" "Trips/"`. A path ending in `/` moves it into that folder; without the `/` it renames the file.

**Old video formats** (VOB, MPG, AVI, MKV, WMV, MTS, 3GP, FLV) don't play in browsers, so Attic converts them to MP4 before uploading, at a quality that looks the same. This needs ffmpeg (step 1). It is quick: camcorder files that are already in the right format are only repackaged (seconds), and the rest is converted with your computer's graphics chip when it has one. The files on your computer are not changed. A DVD's `VTS_01_1.VOB`, `VTS_01_2.VOB`, … are joined into one `VTS_01.mp4`. Without ffmpeg, these files are skipped and everything else still uploads.

iPhone `.heic` photos are uploaded as they are, but only Safari shows them. To convert them to `.jpg` first: on Mac `mkdir jpg && sips -s format jpeg -s formatOptions 92 *.heic --out jpg/`; on Windows install ImageMagick (`winget install ImageMagick.ImageMagick`) and run `magick IMG_1234.heic -quality 92 IMG_1234.jpg`.

It asks for your passphrase each time. To type it only once per terminal window:
- Mac / Linux: `export TS_PASSPHRASE="your passphrase"`
- Windows: `$env:TS_PASSPHRASE = "your passphrase"`

Big uploads take a while. You can stop at any time (Ctrl+C or close the window); running the same command again carries on, and files already uploaded are skipped.

## 7. See and download

```
bun run attic ls
```

lists everything with a short id in front, for example `5c787d66  843.9 MiB  2026-12-08  Goa 2024/beach.mov`. To download one, use its id or its full name:

```
bun run attic get 5c787d66
```

`bun run attic --help` shows everything else: rename, move, delete, check a file, change the passphrase.

## 8. Watch in a browser

If someone already hosts Attic for you, open their link and sign in with Telegram once: type your 10-digit mobile number (+91 is added for you; outside India, start with + and your country code), then the code Telegram sends you. Then enter your passphrase; the eye button shows what you typed. Tick **Keep me unlocked on this device** so you don't have to type it every time. With a keyboard or TV remote: **↑ ↓** move through the list, **→ / ←** open or close a folder, **Enter** opens, **Space** (or the remote's play button) plays or pauses, **← / →** on the video skip 10 seconds, **F** switches full screen.

To run it on your own computer instead:
1. Create a file `web/.env.local` with your keys from step 3:
   ```
   VITE_API_ID=12345
   VITE_API_HASH=your_api_hash
   ```
2. Run `bun run web` and open http://localhost:5173.

## Sharing with someone

Your vault is two private channels in your Telegram: `ts-index` (the list of files) and `ts-data` (the files themselves). Someone else can watch it once they are in **both** channels and know the passphrase. They use their own Telegram account; they don't need yours.

**1. Add them**, either way:
- From the terminal: `bun run attic share add @their_telegram_username`. If their privacy settings block it, it prints a one-time invite link to send them instead.
- Or in the Telegram app: open `ts-index`, tap its name, then **Subscribers → Add Subscribers**. Do the same in `ts-data`. Add them as a subscriber, never as an admin.

**2. Give them the passphrase** yourself, in person or on a call, not in a chat.

**3. They open the web app**, sign in with their own Telegram, and enter the passphrase.

They can watch and download everything in the vault, now and later, but can't add, change or delete anything. There is no sharing of single folders.

**To take it away:** `bun run attic share rm @their_telegram_username` (or remove them from both channels in Telegram), then change the passphrase with `bun run attic passwd`, since they know the old one.

## Putting the web app online

The web app is a static site. On [Cloudflare Pages](https://pages.cloudflare.com) (free): create a project from this GitHub repo with

- Build command: `bun install --frozen-lockfile && bun run --cwd web build`
- Build output directory: `web/dist`
- Environment variables: `VITE_API_ID`, `VITE_API_HASH`, and `BUN_VERSION` = `1.4.5`

Give it an address of its own (like `something.pages.dev`), not a folder on a site shared with other projects, because your Telegram sign-in is stored per address.

## If something goes wrong

- **"vault not found"**: this computer is signed in to a different Telegram account. Run `bun run attic login` again with the right one.
- **"script not found attic"**: you're not inside the `attic` folder. Run `cd attic` first.
- **Upload or download stopped**: run the same command again. It carries on from where it stopped.
- **A video won't play in the browser**: the browser can't play that format (often iPhone videos on older PCs). Use the download button and open it on your computer.
- **Web page says "Something went wrong"**: reload the page. If it keeps happening, press F12 and look at the Console.
- **Telegram says "too many tries" or "FLOOD"**: wait a few minutes (for `init`, a few hours) and try again.
- **Forgot the passphrase**: there's no way back. That's the price of nobody else being able to open your files.
- Keep another copy of anything you can't afford to lose.
