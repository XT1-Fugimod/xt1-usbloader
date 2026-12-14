@echo off
rem Windows: runs load-all.sh with Git Bash (not WSL). Set the image first:
rem   set IMG=D:\x70view-images\img-xt1-552
rem   load-all.cmd
rem or pass it: load-all.cmd --image D:\x70view-images\img-xt1-552
"%ProgramFiles%\Git\bin\bash.exe" "%~dp0load-all.sh" %*
pause
