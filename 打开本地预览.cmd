@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 未检测到 Node.js。请直接双击 index.html 查看设计。
  echo 邀请链接的完整演示需要安装 Node.js 后再运行本工具。
  pause
  exit /b 1
)
echo 预览地址：http://127.0.0.1:8787
echo 请保留此窗口，浏览器打开上述地址。按 Ctrl+C 停止。
node tools/preview.mjs
pause
