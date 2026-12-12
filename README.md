# GTA V Mod Manager

Search GTA5-Mods.com, download mods from their original release pages, and install supported releases for GTA V Story Mode on Windows.

![Discover mods in GTA V Mod Manager](Overview.png)

## Open the app

Run **GTA V Mod Manager Setup** to install the Windows app, or run `GTA V Mod Manager.exe` from the extracted portable ZIP. The app checks GitHub for updates in the background on launch. When an update is available, use **Update to …** in the sidebar to download and verify the new Windows installer. [Published Windows packages](https://github.com/tokbceliwemers/gta-v-mod-manager/releases)

The app starts with `C:\Program Files\Rockstar Games\Grand Theft Auto V Enhanced` selected. Click the game name above **Play Story Mode** to open **Game setup**, then use **Choose folder** to select another Enhanced or Legacy installation. The app reads the edition and build from the selected game's executable.

## Install a mod

1. In **Discover**, choose a sidebar category or press **Ctrl+K** to search. Use **Any edition** to filter results by tagged or labeled compatibility. The app searches across GTA5-Mods pages to collect up to 30 matches at a time. Select a result to see its description, available releases, and any listed game builds.
2. Choose a version to see how its listed compatibility compares with the selected game. Click **Download for review**, then **Review install** to see file changes and dependencies. Click **Install mod** once you approve the plan. The **Downloads** tab queues files and lets you cancel, retry, or review a finished archive.
3. Use **Play Story Mode** after installation. **Check setup** compares the current game build, tracked files, and available ModDrop V diagnostics. The app warns before launching when the build or a setup check needs review.

| Reviewed release | GTA V Legacy | GTA V Enhanced | Dependencies |
| --- | --- | --- | --- |
| First Person Extended 1.1.1 | 1.0.3889.0 | 1.0.1158.16 | ASI loader |
| Simple Camera 3.3 | 1.0.3889.0 | 1.0.1158.16 | ASI loader and Script Hook V |

The catalog installer verifies each reviewed archive and its required files. It reuses a compatible loader when one is present and downloads the reviewed dependency when needed.

## Install with ModDrop V

When an archive needs ModDrop V, the app downloads the official 2.0.1 release, verifies its SHA-256, and saves the tool with your app data. You can also use **Download ModDrop V** in **Install archive** to set it up ahead of time, or **Use existing copy** to select an installed `mdvctl.exe`. [ModDrop V on GTA5-Mods](https://www.gta5-mods.com/tools/moddropv-install-any-mods-in-just-a-few-clicks)

1. Download a mod from GTA5-Mods or use **Choose archive** for a ZIP, RAR, 7Z, or OIV file. Use **Install type** when the package needs a specific option.
2. Click **Preview install**. ModDrop V lists file changes, required dependencies, and any changes to the game's Story Mode setup. Close GTA V before applying the plan.
3. Review the plan and click **Install package**. The app checks that the plan still matches before applying it.
4. Under **Installed**, use **Load history** to see mods and changes tracked by ModDrop V. **Undo latest ModDrop V change** shows the change for confirmation. ModDrop V manages loaders and limit adjusters as shared setup.

**Play Story Mode** starts `PlayGTAV.exe` in the selected folder with Rockstar's offline option. If your launcher blocks Story Mode mods, check its BattlEye setting. [Rockstar's offline launch instructions](https://support.rockstargames.com/articles/25mTxnG63MfCGZua50IhjH/launching-grand-theft-auto-v-on-pc-in-offline-mode) · [Rockstar's BattlEye FAQ](https://support.rockstargames.com/articles/1nenwhZlVrJY6CTFeSS2Fx/grand-theft-auto-online-battleye-faq)

## View and clean a game installation

**Installed** scans the selected GTA V folder for managed mods, loose ASI plugins, loaders, scripts, and common mod folders. Filter the library by name or file path. Use **Disable**, **Enable**, or **Remove** on a tracked mod. **Mod profiles** saves the enabled catalog and ModDrop V mods for each installation, and **Check file conflicts** shows the ModDrop V file-priority report.

With GTA V closed, **Clean game folder** displays a warning for the selected installation. Confirming moves the detected files and folders to a backup beside it. **Restore last cleanup** brings files back where the destination is free. **Open last cleanup backup** shows the files and their original paths. Use your launcher’s verification to restore original game files edited directly by a mod. [Rockstar’s file verification instructions](https://support.rockstargames.com/articles/1LPrvXoriD2629aSKW2gnQ/how-to-verify-game-files-in-the-rockstar-games-launcher)

## Run from source

From this folder, use Node.js 22.12 or newer and run the following PowerShell commands. [Node.js downloads](https://nodejs.org/)

```powershell
npm ci
npm start
```

`npm start` builds the local browser bundle for Discover's Aceternity UI Spotlight and Glowing Effect. Run `npm run build:windows` to build the Windows x64 setup and portable ZIP in `dist`. [Aceternity UI registry](https://ui.aceternity.com/docs/cli)

Run `npm test` for the archive, build detection, installation, undo, and recovery tests. The tests use disposable folders.
