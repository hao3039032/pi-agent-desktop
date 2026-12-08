; Tauri's NSIS installer only adds files: an overwrite install never clears
; the previous payload, so a stale resources/server/node_modules keeps
; shadowing the freshly installed one through Node's nearest-module
; resolution and crashes the server at import time (issue #72).
;
; Tauri's installer.nsi invokes NSIS_HOOK_PREINSTALL *before* its own
; CheckIfAppIsRunning macro. Therefore we must stop the main executable first:
; if the user cancels the prompt or shutdown fails, Abort fires before any
; RMDir runs, keeping the existing install intact instead of leaving it with
; server.js present and node_modules wiped ("Cannot find module 'next'").
;
; Next, stop any bundled node.exe / pi.exe still running from this exact
; $INSTDIR via Windows Restart Manager. That covers upgrades from older builds
; whose updater exited via std::process::exit(0) without stopping DesktopServer
; as well as manual installs where CheckIfAppIsRunning terminated the shell
; without RunEvent::Exit. Registering the full path targets only this install's
; executables and never touches system Node or other installations.
;
; The same goes for the page cache (issue #149): the package ships no
; server\route-cache, Next writes one at runtime from the build's prerendered
; pages and reads it before them, so an upgrade would keep serving the old UI.
; desktop-server.cjs repeats this check on start for installs made before the
; hook existed.
!define /ifndef ERROR_MORE_DATA 234

!macro StopBundledProcess executablePath
  ${If} ${FileExists} "${executablePath}"
    !insertmacro RestartManager_StartSession $R0
    ${If} $R0 != ""
      !insertmacro RestartManager_RegisterFile $R0 "${executablePath}"
      ${If} $0 = 0
        System::Call 'RSTRTMGR::RmGetList(p R0, *i .r1, *i .r2, p 0, *i .r3) i .r0'
        ${If} $0 = ${ERROR_MORE_DATA}
          System::Call 'RSTRTMGR::RmShutdown(p R0, i ${RmForceShutdown}, p 0) i .r0'
        ${EndIf}
      ${EndIf}
      !insertmacro RestartManager_EndSession $R0
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro StopBundledProcess "$INSTDIR\resources\node\node.exe"
  !insertmacro StopBundledProcess "$INSTDIR\resources\pi\pi.exe"

  RMDir /r "$INSTDIR\resources\server\node_modules"
  ; Next's runtime route-cache wins over fresh prerendered pages, and its
  ; namespace is route-based rather than build-id-based, so an upgrade would
  ; keep serving the previous UI. Clear it explicitly, then drop the whole
  ; generated build payload (which subsumes it) so old HTML/RSC and hashed JS
  ; cannot survive either. The installer immediately writes the new build;
  ; sessions and settings live outside it.
  RMDir /r "$INSTDIR\resources\server\.next-desktop\server\route-cache"
  RMDir /r "$INSTDIR\resources\server\.next-desktop"
!macroend
