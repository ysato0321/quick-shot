; Moves an installation made under the former product name "quick-shot"
; to QuickShot. App data lives under the bundle identifier and is left alone.
!define LEGACY_PRODUCTNAME "quick-shot"

Var LegacyInstallDir
Var LegacyPublisher

!macro NSIS_HOOK_PREINSTALL
  StrCpy $LegacyInstallDir ""
  ReadRegStr $LegacyPublisher SHCTX "${WINDOWSUNINSTKEY}\${LEGACY_PRODUCTNAME}" "Publisher"
  ${If} $LegacyPublisher == "${MANUFACTURER}"
    ReadRegStr $LegacyInstallDir SHCTX "${MANUKEY}\${LEGACY_PRODUCTNAME}" ""
    ${If} $LegacyInstallDir != ""
      !insertmacro CheckIfAppIsRunning "$LegacyInstallDir\${MAINBINARYNAME}.exe" "${LEGACY_PRODUCTNAME}"
    ${EndIf}
  ${EndIf}
!macroend

; Update installs skip shortcut creation, so carry the old shortcuts over.
!macro MigrateLegacyShortcut folder
  !insertmacro IsShortcutTarget "${folder}\${LEGACY_PRODUCTNAME}.lnk" "$LegacyInstallDir\${MAINBINARYNAME}.exe"
  Pop $ShortcutTargetMatches
  ${If} $ShortcutTargetMatches = 1
    !insertmacro UnpinShortcut "${folder}\${LEGACY_PRODUCTNAME}.lnk"
    Delete "${folder}\${LEGACY_PRODUCTNAME}.lnk"
    ${If} $NoShortcutMode != 1
      CreateShortcut "${folder}\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "${folder}\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $LegacyInstallDir != ""
    !insertmacro MigrateLegacyShortcut "$SMPROGRAMS"
    !insertmacro MigrateLegacyShortcut "$DESKTOP"
    ${If} $LegacyInstallDir != $INSTDIR
      Delete "$LegacyInstallDir\${MAINBINARYNAME}.exe"
      Delete "$LegacyInstallDir\uninstall.exe"
      RMDir "$LegacyInstallDir"
    ${EndIf}
    DeleteRegKey SHCTX "${WINDOWSUNINSTKEY}\${LEGACY_PRODUCTNAME}"
    DeleteRegKey SHCTX "${MANUKEY}\${LEGACY_PRODUCTNAME}"
  ${EndIf}
!macroend
