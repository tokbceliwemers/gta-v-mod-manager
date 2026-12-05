# GTA V Mod Manager

Search GTA5-Mods.com, download mods from their original release pages, and install supported releases for GTA V Story Mode on Windows.

## Open the app

Download the [Windows x64 package](https://github.com/tokbceliwemers/gta-v-mod-manager/releases/latest/download/GTA-V-Mod-Manager-1.0.0-win-x64.zip), extract the ZIP, and run `GTA V Mod Manager.exe` from the extracted folder. Keep the executable, `resources` folder, and license notices together.

The app starts with `C:\Program Files\Rockstar Games\Grand Theft Auto V Enhanced` selected. Use **Choose folder** to select a different Enhanced installation or the Legacy folder. The app reads the edition and build from the selected game's executable.

## Install a mod

1. Search for a mod and open its page in the GTA5-Mods view.
2. Click **Download** on the mod page, then confirm on the download page. The manager saves the original download and automatically installs the reviewed releases below when the selected edition and build match.
3. Use **Play Story Mode** after installation. Use **Undo last install** to remove the most recent managed install in that game folder. Undo removes the files the app added that still match their recorded hashes.

| Reviewed release | GTA V Legacy | GTA V Enhanced | Dependencies |
| --- | --- | --- | --- |
| First Person Extended 1.1.1 | 1.0.3889.0 | 1.0.1158.16 | ASI loader |
| Simple Camera 3.3 | 1.0.3889.0 | 1.0.1158.16 | ASI loader and Script Hook V |

The installer verifies each reviewed archive and its required files. It reuses a compatible loader when one is present and downloads the reviewed dependency when needed. For other mods, use **Open saved downloads** and follow the instructions on the mod's page.

**Play Story Mode** starts `PlayGTAV.exe` in the selected folder with Rockstar's offline option. If your launcher blocks Story Mode mods, check its BattlEye setting. [Rockstar's offline launch instructions](https://support.rockstargames.com/articles/25mTxnG63MfCGZua50IhjH/launching-grand-theft-auto-v-on-pc-in-offline-mode) · [Rockstar's BattlEye FAQ](https://support.rockstargames.com/articles/1nenwhZlVrJY6CTFeSS2Fx/grand-theft-auto-online-battleye-faq)

## Run from source

From this folder, use Node.js 22.12 or newer and run the following PowerShell commands. [Node.js downloads](https://nodejs.org/)

```powershell
npm ci
npm start
```

Run `npm test` for the archive, build detection, installation, undo, and recovery tests. The tests use disposable folders.
