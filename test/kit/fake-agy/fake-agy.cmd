@echo off
rem Windows wrapper for fake-agy.mjs, so it can stand in for agy.exe by path.
node "%~dp0fake-agy.mjs" %*
