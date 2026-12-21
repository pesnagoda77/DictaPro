import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart'
    show LicenseEntryWithLineBreaks, LicenseRegistry;
import 'package:flutter/services.dart' show rootBundle;
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';
import 'package:hive_flutter/hive_flutter.dart';
import 'audio_service.dart';
import 'main_shell.dart';
import 'splash_screen.dart';
import 'app_strings.dart';
import 'theme/app_theme.dart';
import 'locale_controller.dart';
import 'services/purchase_service.dart';
import 'services/local_notify.dart';

void main() async {
  WidgetsFlutterBinding.ensureInitialized();

  // Task 134: полные тексты лицензий нативных компонентов (onnxruntime,
  // silero_vad, sherpa-onnx, GigaAM, Whisper, шрифты Onest/Roboto/JetBrains
  // Mono) регистрируем в LicenseRegistry — системный showLicensePage
  // показывает их вместе с лицензиями pub-пакетов. Тексты — в assets/licenses.
  LicenseRegistry.addLicense(() async* {
    const items = <List<String>>[
      ['onnxruntime', 'assets/licenses/MIT-onnxruntime.txt'],
      ['silero_vad', 'assets/licenses/MIT-silero-vad.txt'],
      ['sherpa-onnx', 'assets/licenses/APACHE-2.0-sherpa-onnx.txt'],
      ['GigaAM', 'assets/licenses/MIT-gigaam.txt'],
      ['Whisper', 'assets/licenses/MIT-whisper.txt'],
      ['Onest', 'JetBrains Mono', 'assets/licenses/OFL-1.1-fonts.txt'],
      ['Roboto', 'assets/licenses/APACHE-2.0-roboto.txt'],
    ];
    for (final it in items) {
      final path = it.last;
      final packages = it.sublist(0, it.length - 1);
      final text = await rootBundle.loadString(path);
      yield LicenseEntryWithLineBreaks(packages, text);
    }
  });

  // 31.10 (Славан): чёрный экран Сути = тихое исключение построения,
  // релиз его глотает. Пишем в диагностический журнал всё подряд.
  FlutterError.onError = (details) {
    PurchaseService.trace('FLUTTER ERROR: ' +
        (details.exception.toString() +
                (details.stack?.toString() ?? ''))
            .substring(0, 1500));
  };

  // Foreground-сервис: запись продолжается при выключенном экране
  FlutterForegroundTask.init(
    androidNotificationOptions: AndroidNotificationOptions(
      channelId: 'dictapro_recording',
      channelName: AppStrings.tGlobal('notif_channel_recording'),
      channelImportance: NotificationChannelImportance.LOW,
      priority: NotificationPriority.LOW,
    ),
    iosNotificationOptions: const IOSNotificationOptions(),
    foregroundTaskOptions: ForegroundTaskOptions(
      eventAction: ForegroundTaskEventAction.nothing(),
      // Task 116 П.7: во время расшифровки экран может погаснуть —
      // частичный wake-lock не даём системе уронить сервис в doze.
      allowWakeLock: true,
    ),
  );
  await Hive.initFlutter();
  await AudioService().init();
  // Task 054: права на полную версию из локального кэша + перепроверка
  // в Store (без сети — остаёмся на кэше).
  await PurchaseService.instance.init();
  // Task 056: локальные уведомления «Расшифровка готова» (работают офлайн).
  await LocalNotify.instance.init();
  // Выбранная тема (тёмная/светлая) — из памяти устройства
  await ThemeController.instance.load();
  await LocaleController.instance.load();
  // Модель GigaAM готовится лениво при первой расшифровке
  // (GigaamService.ensureModelReady) — старт приложения не блокируем.
  runApp(const DictaProApp());
}

class DictaProApp extends StatelessWidget {
  const DictaProApp({super.key});

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<ThemeMode>(
      valueListenable: ThemeController.instance.mode,
      builder: (context, mode, _) => ValueListenableBuilder<Locale?>(
        valueListenable: LocaleController.instance.locale,
        builder: (context, loc, __) => MaterialApp(
        onGenerateTitle: (ctx) => AppStrings.t('app_title', ctx),
        debugShowCheckedModeBanner: false,
        theme: AppTheme.light(),
        darkTheme: AppTheme.dark(),
        themeMode: mode,
        locale: loc,
        // Task 060: без этого Flutter считал язык 'en' и новые строки
        // (сплэш-слоган, предупреждение о длинной записи) выходили по-английски.
        supportedLocales: const [
          Locale('ru'),
          Locale('en'),
          Locale('de'),
          Locale('fr'),
          Locale('es'),
          Locale('it'),
        ],
        localizationsDelegates: const [
          GlobalMaterialLocalizations.delegate,
          GlobalWidgetsLocalizations.delegate,
          GlobalCupertinoLocalizations.delegate,
        ],
        localeResolutionCallback: (locale, supported) {
          final code = locale?.languageCode;
          for (final l in supported) {
            if (l.languageCode == code) return l;
          }
          return const Locale('en'); // фолбэк для неподдерживаемых языков
        },
        home: const SplashWrapper(),
      ),
      ),
    );
  }
}

class SplashWrapper extends StatefulWidget {
  const SplashWrapper({super.key});

  @override
  State<SplashWrapper> createState() => _SplashWrapperState();
}

class _SplashWrapperState extends State<SplashWrapper> {
  bool _showSplash = true;

  @override
  Widget build(BuildContext context) {
    if (_showSplash) {
      return SplashScreen(
        onComplete: () {
          setState(() {
            _showSplash = false;
          });
        },
      );
    }
    return const MainShell();
  }
}
