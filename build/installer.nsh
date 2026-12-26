# What Gui adds to electron-builder's Windows installer, which includes this file by itself.

!include "LogicLib.nsh"
!include "Win\COM.nsh"
!include "getProcessInfo.nsh"
Var pid

# The two folders an update uses beside Gui's own. They get deleted, so the app's id is in their
# names: nobody has a folder of their own called that.
!define NEW_VERSION "$INSTDIR.${APP_ID}-new"
!define OLD_VERSION "$INSTDIR.${APP_ID}-old"
# How long NEW_VERSION may be: of the 247 characters that Windows allows for a folder, 167 are left
# for the paths in Gui's. scripts/check-windows-update.ts fails when one of them is longer.
!define NEW_VERSION_MAX_LENGTH 80

# An installer holds Gui for one processor, x64 or ARM. electron-builder has its own names for each.
!ifdef APP_ARM64
  !ifdef APP_64
    !error "build/installer.nsh doesn't know about an installer for both processors"
  !endif
  !define APP_FILES arm64_app_files
  !define APP_ARCHIVE app-arm64
  !define APP_UNPACKED_SIZE ${APP_ARM64_UNPACKED_SIZE}
!else
  !define APP_FILES x64_app_files
  !define APP_ARCHIVE app-64
  !define APP_UNPACKED_SIZE ${APP_64_UNPACKED_SIZE}
!endif

!macro customInit
  # Here, before anything changes: on another PC, electron-builder's steps would remove the Gui
  # that's there and unpack nothing. The one for x64 works on ARM too.
  !ifdef APP_ARM64
    ${ifNot} ${IsNativeARM64}
      MessageBox MB_OK|MB_ICONEXCLAMATION "This is Gui for Windows on ARM, and this PC has another processor. Get Gui for it at usegui.com/download." /SD IDOK
      SetErrorLevel 1
      Quit
    ${endIf}
  !endif

  # Quitting Gui with an update waiting starts its installer with `--updated /S` (electron-updater's
  # addQuitHandler). It shows its window after all: whoever wants Gui back meanwhile sees what is
  # going on. A plain /S (winget, scripts) stays silent.
  ${if} ${isUpdated}
    SetSilent normal
  ${endIf}

  Var /GLOBAL hadDesktopShortcut
  ${if} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
    StrCpy $hadDesktopShortcut "true"
  ${endIf}
!macroend

# Runs once the window is there, in place of electron-builder's look for a running Gui. The two
# lines after the window's are that look, and getProcessInfo.nsh and $pid above belong to it.
!macro customCheckAppRunning
  # Gui has closed by now, so Windows opens the window behind whatever is in front. This puts it
  # above the other windows, once, and leaves the keyboard where it is.
  ${if} ${isUpdated}
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p -1, i 0, i 0, i 0, i 0, i 0x13)'
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p -2, i 0, i 0, i 0, i 0, i 0x13)'
  ${endIf}
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  !ifndef BUILD_UNINSTALLER
    !insertmacro updateBySwapping
  !endif
!macroend

# electron-builder removes the old version, unpacks the new one, and copies it into place. That
# takes a while, and an installer that ends meanwhile leaves no Gui at all. So an update unpacks the
# new version beside the old one, which stays whole, and then swaps the two folders by renaming
# them. It takes the place of those steps of electron-builder's and of nothing else: joinSteps below
# is where its own steps go on.
!macro updateBySwapping
  !ifdef UNINSTALLER_ICON
    !error "build/installer.nsh doesn't know about this part of electron-builder's steps yet"
  !endif

  # An update that ended between its two renames left Gui under its other name. This gives it back,
  # and fails, as it should, whenever there is a Gui.
  Rename "${OLD_VERSION}" "$INSTDIR"

  ${if} ${FileExists} "$appExe"
    # Left by an update that ended at another moment
    RMDir /r "${NEW_VERSION}"
    RMDir /r "${OLD_VERSION}"
  ${endIf}

  ${if} ${isUpdated}
  ${andIf} ${FileExists} "$appExe"
  ${andIf} $perUserInstallationFolder == $INSTDIR
    # The archive is nearly all of this installer. Without room for it an update can't work, but
    # electron-builder's steps would remove the old version first and leave half of the new one.
    FileOpen $1 "$EXEPATH" r
    FileSeek $1 0 END $2
    FileClose $1
    IntOp $2 $2 / 1024
    !insertmacro freeSpace "$PLUGINSDIR"
    ${if} $0 L< $2
      !insertmacro keepOldVersion
    ${endIf}

    # Two versions side by side need a longer path than electron-builder's steps do, and a folder
    # beside Gui's. Nothing has changed yet, so an update that lacks one of them goes on with those
    # steps.
    StrLen $1 "${NEW_VERSION}"
    ${if} $1 > ${NEW_VERSION_MAX_LENGTH}
      Goto otherSteps
    ${endIf}

    CreateDirectory "${NEW_VERSION}"
    ${ifNot} ${FileExists} "${NEW_VERSION}\*.*"
      # Whoever may not make that folder couldn't make Gui's again either, once electron-builder's
      # steps have removed it. Windows keeps a folder that is a program's current one.
      SetOutPath $INSTDIR
      Goto otherSteps
    ${endIf}

    # As electron-builder has it, so that the installer holds these files once, not twice
    SetCompress off
    !insertmacro ${APP_FILES}
    SetCompress "${COMPRESS}"
    # Looked at with the archive in place, which may be on the same disk. Files take a bit more room
    # than their size: 32 MB is plenty for that.
    IntOp $2 ${APP_UNPACKED_SIZE} + 32768
    !insertmacro freeSpace "$INSTDIR"
    ${if} $0 L< $2
      !insertmacro keepOldVersion
    ${endIf}
    SetOutPath "${NEW_VERSION}"
    Nsis7z::Extract "$PLUGINSDIR\${APP_ARCHIVE}.${COMPRESSION_METHOD}"
    # Windows doesn't rename a folder that a program, this one included, has as its current one.
    SetOutPath "$PLUGINSDIR"

    # Nsis7z doesn't say when it failed. The old version stays then: with an archive that can't be
    # unpacked, electron-builder's steps would remove it and have nothing to put in its place.
    StrCpy $0 "${NEW_VERSION}"
    Call folderSize
    ${if} $0 != ${APP_UNPACKED_SIZE}
      !insertmacro keepOldVersion
    ${endIf}

    # For up to 5 seconds, because a virus scanner may have one of the files open for a moment
    ${for} $1 1 10
      Call swapFolders
      ${ifNot} ${FileExists} "${NEW_VERSION}\*.*"
        Goto swapped
      ${endIf}
      Sleep 500
    ${next}

    # Someone may have opened Gui meanwhile: Windows doesn't let anyone write to a running program.
    # It stays open and as it is, and installs the update when it quits.
    ${if} ${FileExists} "$appExe"
      ClearErrors
      FileOpen $0 "$appExe" a
      ${if} ${errors}
        Quit
      ${endIf}
      FileClose $0
    ${endIf}

    # Another program uses the folder. electron-builder's steps can often do without the renames,
    # and ask for help when they can't.
    RMDir /r "${NEW_VERSION}"

    # Those steps remove the old version first, so without enough room they would leave no Gui. They
    # need it for the archive, the unpacked files and the copy of them that becomes Gui, or, with
    # Gui on another disk, for the old version, which they move here. That is less than three times
    # the unpacked files.
    otherSteps:
    IntOp $2 ${APP_UNPACKED_SIZE} * 3
    !insertmacro freeSpace "$PLUGINSDIR"
    ${if} $0 L< $2
      !insertmacro keepOldVersion
    ${endIf}
    IntOp $2 ${APP_UNPACKED_SIZE} + 32768
    !insertmacro freeSpace "$INSTDIR"
    ${if} $0 L< $2
      !insertmacro keepOldVersion
    ${endIf}
  ${endIf}
!macroend

# Sets $0 to the KB free on the disk of FOLDER, or to a lot if Windows doesn't say
!macro freeSpace FOLDER
  System::Call 'kernel32::GetDiskFreeSpaceExW(w "${FOLDER}", *l .r0, p 0, p 0)i.r1'
  System::Int64Op $0 / 1024
  Pop $0
  ${if} $1 = 0
    StrCpy $0 0x7fffffff
  ${endIf}
!macroend

!macro keepOldVersion
  MessageBox MB_OK|MB_ICONEXCLAMATION "$(decompressionFailed)" /SD IDOK
  Quit
!macroend

# electron-builder's steps come by here right after they have unpacked the new version. An update
# that swapped the folders joins them here, as if they had: they go on to keep a copy of the
# installer for the next update's download, and to write the uninstaller, the registry entries and
# the shortcuts.
!macro joinSteps
  Goto unpacked
  swapped:
    # What electron-builder finds for an update, in a step that was passed over
    StrCpy $keepShortcuts "true"
    SetOutPath $INSTDIR
  unpacked:
!macroend

# electron-builder has a place for each processor, and both would come by here.
!ifdef APP_ARM64
  !macro customFiles_arm64
    !insertmacro joinSteps
  !macroend
!else
  !macro customFiles_x64
    !insertmacro joinSteps
  !macroend
!endif

# Sets $0 to the size of the files in the folder $0 in KB, rounded up, as electron-builder counts
# them for APP_UNPACKED_SIZE. The sizes come from Windows' listings of the folders: ${GetSize}
# opens every file, and a virus scanner then reads each new one while the installer waits. It's a
# function because NSIS moves its progress bar after every instruction that isn't in one, and this
# took 15 seconds instead of one as a macro.
!ifndef BUILD_UNINSTALLER
Function folderSize
  # The folders still to look in, on NSIS's stack, with an empty name at the end
  Push ""
  Push $0
  StrCpy $0 1023
  # Holds a WIN32_FIND_DATAW
  System::Alloc 592
  Pop $1
  ${do}
    Pop $2
    ${if} $2 == ""
      ${break}
    ${endIf}
    System::Call 'kernel32::FindFirstFileW(w "$2\*", p r1)p.r3'
    ${if} $3 P<> -1
      ${do}
        # Its attributes, of which 16 says that it's a folder, its size and its name
        System::Call '*$1(&i4 .r4, &v28, &i4 .r5, &v8, &w260 .r6)'
        IntOp $4 $4 & 16
        ${if} $4 = 0
          IntOp $0 $0 + $5
        ${elseIf} $6 != "."
        ${andIf} $6 != ".."
          Push "$2\$6"
        ${endIf}
        System::Call 'kernel32::FindNextFileW(p r3, p r1)i.r4'
      ${loopUntil} $4 = 0
      System::Call 'kernel32::FindClose(p r3)'
    ${endIf}
  ${loop}
  System::Free $1
  IntOp $0 $0 / 1024
FunctionEnd

# Also a function for its speed: between the first two renames there is no Gui.
Function swapFolders
  Rename "$INSTDIR" "${OLD_VERSION}"
  Rename "${NEW_VERSION}" "$INSTDIR"
  # Puts the old version back if only the first one worked. Otherwise there is a Gui, and it fails.
  Rename "${OLD_VERSION}" "$INSTDIR"
FunctionEnd
!endif

# Takes the unpacked files away once the window has closed. NSIS does that too, but only after it
# has unloaded the plugin that draws the window, without waiting for that plugin's threads. Now and
# then one is still in there, and the installer crashes and leaves all those files behind. Done
# here, it gives them the time to end.
Function .onGUIEnd
  RMDir /r "$PLUGINSDIR\7z-out"
  # So do the versions an update didn't use and replaced, the old one only if there is a Gui.
  RMDir /r "${NEW_VERSION}"
  ${if} ${FileExists} "$INSTDIR\${PRODUCT_FILENAME}.exe"
    RMDir /r "${OLD_VERSION}"
  ${endIf}
FunctionEnd

# Uninstalling Gui takes what a cut off update left with it.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    RMDir /r "${NEW_VERSION}"
    RMDir /r "${OLD_VERSION}"
  ${endIf}
!macroend

# Sets $0 to the file a shortcut opens, or to nothing if the shortcut isn't there. NSIS has no
# instruction for that, so this asks Windows.
!macro readShortcut SHORTCUT
  StrCpy $0 ""
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r1 ""
  ${if} $1 P<> 0
    ${IUnknown::QueryInterface} $1 '("${IID_IPersistFile}", .r2)'
    ${if} $2 P<> 0
      ${IPersistFile::Load} $2 '("${SHORTCUT}", 0)'
      ${IShellLink::GetPath} $1 '(.r0, ${NSIS_MAX_STRLEN}, 0, 0)'
      ${IUnknown::Release} $2 ""
    ${endIf}
    ${IUnknown::Release} $1 ""
  ${endIf}
!macroend

!macro customInstall
  # A shortcut opened while Gui.exe is away is lost: Windows offers to delete it, with Yes as the
  # default, or points it at the temporary folder where the old version is being deleted.
  # electron-builder makes shortcuts only in a first install ($keepShortcuts), so here its own
  # macros make the lost ones again: the Start menu's always, the desktop's if this installer found
  # one. A shortcut that opens something stays as it is, with anything a person changed in it.
  StrCpy $keepShortcuts "false"
  !insertmacro readShortcut "$newStartMenuLink"
  ${ifNot} ${FileExists} $0
    !insertmacro addStartMenuLink $keepShortcuts
  ${endIf}
  !insertmacro readShortcut "$newDesktopLink"
  ${ifNot} ${FileExists} $0
  ${andIf} $hadDesktopShortcut == "true"
    !insertmacro addDesktopLink $keepShortcuts
  ${endIf}

  # An installer that shows its window starts Gui at its end, but whoever just quit Gui doesn't
  # want it back. Restart to Update passes --force-run.
  ${if} ${isUpdated}
  ${andIfNot} ${isForceRun}
    !insertmacro quitSuccess
  ${endIf}
!macroend
