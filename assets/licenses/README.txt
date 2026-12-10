DictaPro — тексты лицензий сторонних компонентов (обязательные к распространению с приложением)

Состав:
- APACHE-2.0-sherpa-onnx.txt — движок распознавания sherpa-onnx (k2-fsa), Apache License 2.0.
- MIT-whisper.txt — мультиязычная модель Whisper (OpenAI), MIT.
- MIT-gigaam.txt — модель распознавания речи GigaAM (GigaChat Team / SberDevices), MIT.
- MIT-onnxruntime.txt — инференс-движок onnxruntime (Microsoft), MIT.
- MIT-silero-vad.txt — детектор речи/тишины silero_vad (Silero Team), MIT.
- OFL-1.1-fonts.txt — шрифты Onest, Roboto и JetBrains Mono, SIL Open Font License 1.1.

Task 134: экран «Лицензии» возвращён в интерфейс («О программе» → «Открыть
полные тексты лицензий»). Системный showLicensePage показывает лицензии
pub-пакетов плюс эти шесть текстов — они регистрируются в LicenseRegistry
при старте приложения (lib/main.dart). Тексты остаются внутри дистрибутива
как flutter-ассеты (pubspec.yaml).
