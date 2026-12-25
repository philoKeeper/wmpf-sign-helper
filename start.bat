@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 位置助手 Pro（扫码签到增强版）
echo.
echo   ============================================
echo    位置助手 Pro  -  扫码签到增强版
echo   ============================================
echo.
echo   [1/2] 启动后台服务 ...
start "" /min "runtime\node.exe" "app\server.mjs"
timeout /t 2 >nul
echo   [2/2] 打开控制台 ...
start "" http://127.0.0.1:62010
echo.
echo   --------------------------------------------
echo    先开本工具，再在微信里打开目标小程序
echo    进入签到页后，在网页里点
echo    「使用签到点坐标（距离归零）」
echo.
echo    * 点一次后自动保持，重开小程序也会自动恢复
echo    * 如果小程序已经开着：关掉它的窗口再打开一次
echo    * 这个窗口不要关（关掉注入器就停了）
echo    * 要停止：关闭本窗口，或运行 stop.bat
echo   --------------------------------------------
echo.
"runtime\python\python.exe" -u wmpf_watch.py
echo.
echo   注入器已退出。按任意键关闭。
pause >nul
