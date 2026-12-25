# What Gui adds to electron-builder's Windows installer, which includes this file by itself.

!include "Win\COM.nsh"
!include "getProcessInfo.nsh"
Var pid

!macro customInit
  # Quitting Gui with an update waiting starts its installer with `--updated /S` (electron-updater's
  # addQuitHandler). It removes the old version before it unpacks the new one, so it shows its
  # window after all: whoever opens Gui meanwhile sees why it isn't there. A plain /S (winget,
  # scripts) stays silent.
  ${if} ${isUpdated}
    SetSilent normal
  ${endIf}

  Var /GLOBAL hadDesktopShortcut
  ${if} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
    StrCpy $hadDesktopShortcut "true"
  ${endIf}
!macroend

# Runs once the window is there, in place of electron-builder's look for a running Gui. The last two
# lines are that look, and getProcessInfo.nsh and $pid above belong to it.
!macro customCheckAppRunning
  # Gui has closed by now, so Windows opens the window behind whatever is in front. This puts it
  # above the other windows, once, and leaves the keyboard where it is.
  ${if} ${isUpdated}
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p -1, i 0, i 0, i 0, i 0, i 0x13)'
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p -2, i 0, i 0, i 0, i 0, i 0x13)'
  ${endIf}
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend

# Takes the unpacked files away once the window has closed. NSIS does that too, but only after it
# has unloaded the plugin that draws the window, without waiting for that plugin's threads. Now and
# then one is still in there, and the installer crashes and leaves all those files behind. Done
# here, it gives them the time to end.
Function .onGUIEnd
  RMDir /r "$PLUGINSDIR\7z-out"
FunctionEnd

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
