@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title אולפן השמע - הורדת שמע מיוטיוב
cd /d "%~dp0"

echo.
echo   ============================================================
echo       אולפן השמע - הורדת שמע מיוטיוב
echo   ============================================================
echo.

REM ---- איתור Python ------------------------------------------
set "PY="
where py >nul 2>&1 && set "PY=py -3"
if not defined PY (
    where python >nul 2>&1 && set "PY=python"
)
if not defined PY (
    echo   [שגיאה] לא נמצא Python במחשב.
    echo   הורד והתקן מ:  https://www.python.org/downloads/
    echo   חשוב לסמן "Add Python to PATH" בהתקנה.
    echo.
    pause
    exit /b 1
)

REM ---- יצירת סביבה וירטואלית --------------------------------
if not exist ".venv\Scripts\python.exe" (
    echo   [1/3] יוצר סביבת עבודה נפרדת...
    %PY% -m venv .venv
    if errorlevel 1 (
        echo   [שגיאה] יצירת הסביבה נכשלה.
        pause
        exit /b 1
    )
) else (
    echo   [1/3] סביבת העבודה כבר קיימת.
)

REM ---- התקנת חבילות ------------------------------------------
echo   [2/3] בודק תלויות...
".venv\Scripts\python.exe" -c "import yt_dlp, flask, imageio_ffmpeg" >nul 2>&1
if errorlevel 1 (
    echo         מתקין חבילות ^(פעם ראשונה בלבד, ייקח דקה^)...
    ".venv\Scripts\python.exe" -m pip install --upgrade pip >nul 2>&1
    ".venv\Scripts\python.exe" -m pip install -r requirements.txt
    if errorlevel 1 (
        echo   [שגיאה] התקנת החבילות נכשלה. בדוק חיבור לאינטרנט.
        pause
        exit /b 1
    )
) else (
    echo         כל התלויות מותקנות.
)

REM ---- הרצה ---------------------------------------------------
echo   [3/3] מפעיל את האתר...
echo.
echo   הכתובת תיפתח בדפדפן בעוד רגע:  http://127.0.0.1:8899
echo   כדי לעצור את האתר: סגור את החלון הזה או לחץ Ctrl+C
echo.

start "" /b cmd /c "timeout /t 3 >nul & start http://127.0.0.1:8899"

set PYTHONIOENCODING=utf-8
".venv\Scripts\python.exe" app.py

echo.
echo   האתר נעצר.
pause
