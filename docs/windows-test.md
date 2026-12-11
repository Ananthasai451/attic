# Attic on Windows: test checklist

Run these in **PowerShell** (Windows Terminal), in order. Use the **ts-test** vault for everything.
Anything that fails: copy the output (or take a screenshot) and note the step number.

## 0. One-time setup

1. Install Bun: `powershell -c "irm bun.sh/install.ps1 | iex"`. Close and reopen the terminal.
2. Unzip `attic.zip` into `C:\Users\<you>` (it already contains an `attic` folder), then `cd C:\Users\<you>\attic`. `dir` should show `package.json`.
3. `bun install`

## 1. CLI

| # | Run | Expect |
|---|---|---|
| 1 | `bun run attic --help` | Help text starting `attic <command>` |
| 2 | `bun run attic login` | Asks api_id and api_hash (from my.telegram.org), then phone, the code Telegram sends, and your 2FA password. Ends logged in. |
| 3 | `bun run attic ls --vault ts-test` | Asks the passphrase. **Note: are the characters hidden while you type, or does a warning about visible typing appear?** Then lists e2e-20g.bin, IMG_0910.MOV, pipe.mov, `3 item(s), 21.6 GiB`. |
| 4 | `dir $env:APPDATA\attic` | Shows `config.json` and `session` |
| 5 | `bun run attic get pipe.mov --vault ts-test` | Downloads 844 MiB to `pipe.mov` in the current folder (a few minutes). Press **Ctrl+C** halfway, run it again: it should continue, not restart. |
| 6 | `bun run attic verify pipe.mov --vault ts-test` | Reports every block OK |
| 7 | Open `pipe.mov` in the Windows Films & TV / Media Player app | Plays |
| 8 | Make a folder `C:\Users\<you>\Test Photos` with 2 or 3 photos, then `bun run attic put "C:\Users\<you>\Test Photos" --vault ts-test` | Uploads them; `ls` shows them as `Test Photos/<name>` with forward slashes |
| 9 | `bun run attic rm "Test Photos/<name>" --vault ts-test` for each | Deleted; `ls` back to 3 items |

To skip typing the passphrase each time: `$env:TS_PASSPHRASE = "…"` (only for this terminal window).

## 2. Web app

1. Create `web\.env.local` with two lines (same values as on the Mac, from my.telegram.org):
   ```
   VITE_API_ID=…
   VITE_API_HASH=…
   ```
2. `bun run web`, then open `http://localhost:5173/?vault=ts-test` in **Edge**, and again in **Chrome**.

| # | Do | Expect |
|---|---|---|
| 10 | Sign in (phone, code, 2FA), then unlock with the passphrase | List of 3 videos |
| 11 | Click **pipe** | Plays within a few seconds; seeking works |
| 12 | Click **IMG_0910** | iPhone HEVC video: may say it can't play in this browser. Note which browser played it. |
| 13 | Click **Save to this device** on pipe | Downloads `pipe.mov` to Downloads; keep the page open until done |
| 14 | Reload the page | Asks only for the passphrase (or nothing, if "Keep me unlocked" was ticked) |

## 3. Report back

For each step: OK, or the error text. Plus: step 3's hidden-typing answer, and step 12's result per browser.
