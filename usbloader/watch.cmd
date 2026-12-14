@echo off
rem Windows: runs watch.sh with Git Bash (not WSL). Set IMG first, or pass --image ^<dir^>.
rem Extra options pass through, e.g. watch.cmd --image D:\x70view-images\img-xt1-552 --set full --duration 0
"%ProgramFiles%\Git\bin\bash.exe" "%~dp0watch.sh" %*
pause
