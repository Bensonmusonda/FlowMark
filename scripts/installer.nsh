!macro RegisterMarkdownExt EXT
  WriteRegStr SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "FlowMark.Markdown" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\FlowMark.exe\SupportedTypes" ".${EXT}" ""
  WriteRegStr SHELL_CONTEXT "Software\FlowMark\Capabilities\FileAssociations" ".${EXT}" "FlowMark.Markdown"
!macroend

!macro UnregisterMarkdownExt EXT
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "FlowMark.Markdown"
!macroend

!macro customInstall
  ; Register FlowMark.exe under Applications for Windows "Open with" menu
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\FlowMark.exe" "FriendlyAppName" "FlowMark"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\FlowMark.exe\DefaultIcon" "" "$INSTDIR\FlowMark.exe,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\FlowMark.exe\shell\open" "FriendlyAppName" "FlowMark"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\FlowMark.exe\shell\open\command" "" '"$INSTDIR\FlowMark.exe" "%1"'

  ; Register capabilities for Windows Default Apps settings
  WriteRegStr SHELL_CONTEXT "Software\FlowMark\Capabilities" "ApplicationName" "FlowMark"
  WriteRegStr SHELL_CONTEXT "Software\FlowMark\Capabilities" "ApplicationDescription" "Minimal distraction-free markdown editor"
  WriteRegStr SHELL_CONTEXT "Software\RegisteredApplications" "FlowMark" "Software\FlowMark\Capabilities"

  !insertmacro RegisterMarkdownExt "md"
  !insertmacro RegisterMarkdownExt "markdown"
  !insertmacro RegisterMarkdownExt "mdown"
  !insertmacro RegisterMarkdownExt "mkd"
  !insertmacro RegisterMarkdownExt "mkdn"

  ; Notify Windows Explorer that file associations changed
  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  !insertmacro UnregisterMarkdownExt "md"
  !insertmacro UnregisterMarkdownExt "markdown"
  !insertmacro UnregisterMarkdownExt "mdown"
  !insertmacro UnregisterMarkdownExt "mkd"
  !insertmacro UnregisterMarkdownExt "mkdn"

  DeleteRegKey SHELL_CONTEXT "Software\Classes\Applications\FlowMark.exe"
  DeleteRegKey SHELL_CONTEXT "Software\FlowMark"
  DeleteRegValue SHELL_CONTEXT "Software\RegisteredApplications" "FlowMark"

  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend
