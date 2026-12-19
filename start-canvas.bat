@echo off
rem 调试用：带控制台的启动方式。日常请双击「启动画布台.vbs」。
cd /d "%~dp0"
title 画布台 - 调试窗口
node server.mjs
if errorlevel 1 pause
