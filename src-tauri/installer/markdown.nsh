!define INKLETTER_PROG_ID "io.inkletter.markdown"
!define INKLETTER_CAPABILITIES "Software\Inkletter\Capabilities"

!macro INKLETTER_REGISTER_EXTENSION EXT
  WriteRegStr HKCU "Software\Classes\.${EXT}\OpenWithProgids" "${INKLETTER_PROG_ID}" ""
  WriteRegStr HKCU "${INKLETTER_CAPABILITIES}\FileAssociations" ".${EXT}" "${INKLETTER_PROG_ID}"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; 仅登记打开方式和系统设置中的候选项，当前用户的默认选择交由 Windows。
  WriteRegStr HKCU "Software\Classes\${INKLETTER_PROG_ID}" "" "Markdown Document"
  WriteRegStr HKCU "Software\Classes\${INKLETTER_PROG_ID}\DefaultIcon" "" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0'
  WriteRegStr HKCU "Software\Classes\${INKLETTER_PROG_ID}\shell\open\command" "" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\"'
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "墨笺"
  WriteRegStr HKCU "${INKLETTER_CAPABILITIES}" "ApplicationName" "墨笺"
  WriteRegStr HKCU "${INKLETTER_CAPABILITIES}" "ApplicationDescription" "墨笺 Markdown 编辑器"
  WriteRegStr HKCU "Software\RegisteredApplications" "Inkletter" "${INKLETTER_CAPABILITIES}"
  !insertmacro INKLETTER_REGISTER_EXTENSION "md"
  !insertmacro INKLETTER_REGISTER_EXTENSION "markdown"
  System::Call "shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue HKCU "Software\Classes\.md\OpenWithProgids" "${INKLETTER_PROG_ID}"
  DeleteRegValue HKCU "Software\Classes\.markdown\OpenWithProgids" "${INKLETTER_PROG_ID}"
  DeleteRegValue HKCU "Software\RegisteredApplications" "Inkletter"
  DeleteRegKey HKCU "${INKLETTER_CAPABILITIES}"
  DeleteRegKey HKCU "Software\Classes\${INKLETTER_PROG_ID}"
  System::Call "shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)"
!macroend
