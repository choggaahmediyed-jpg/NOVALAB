@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto nonode
if exist node_modules goto env
echo Installation des dependances, patientez...
call npm install
if errorlevel 1 goto npmfail
:env
if exist .env goto run
echo.
echo Choisissez un mot de passe pour la page admin.
echo 8 caracteres minimum, lettres et chiffres seulement.
set /p PW=Mot de passe: 
> .env echo ADMIN_PASSWORD=%PW%
>> .env echo PORT=3000
:run
start "" cmd /c "timeout /t 3 >nul & start http://localhost:3000"
echo.
echo Le site fonctionne sur http://localhost:3000   Admin : http://localhost:3000/admin
echo Laissez cette fenetre ouverte. Fermez-la pour arreter le site.
echo.
node server.js
echo.
echo Le serveur s'est arrete. Lisez le message d'erreur ci-dessus.
pause
exit /b 1
:nonode
echo ERREUR : Node.js n'est pas installe.
echo Installez la version LTS depuis https://nodejs.org puis relancez ce fichier.
pause
exit /b 1
:npmfail
echo ERREUR : npm install a echoue. Verifiez votre connexion Internet.
pause
exit /b 1
