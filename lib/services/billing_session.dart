// Сессия биллинга: идентификатор устройства, талоны, отчёты о минутах.
//
// Модуль самодостаточный: пока его никто не вызывает, поведение приложения
// не меняется. Подключать к экрану расшифровки — отдельным шагом вместе
// с проверкой подписи талона.
//
// Что здесь есть:
//   • installId — 16 случайных байт, base32, только в защищённом хранилище;
//   • POST /session — токен и талоны (free / trans);
//   • разбор талона без проверки подписи (см. TODO ниже);
//   • очередь отчётов POST /usage с повторами.
//
// TODO(биллинг): проверка подписи Ed25519 публичным ключом
// 3aeb7079cb836825d5c245e661c50e5311561a6439412d2a26c6e4a629a9443f
// до того, как талон начнёт влиять на доступ. Без проверки талон можно
// подделать правкой локального файла, поэтому в доступ его пускать нельзя.
import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:cryptography/cryptography.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;

import 'billing_config.dart';

class BillingSession {
  BillingSession._();
  static final BillingSession instance = BillingSession._();

  static const _storage = FlutterSecureStorage();
  static const _kInstallId = 'billing_install_id_v1';
  static const _kToken = 'billing_token_v1';
  static const _kTokenExpMs = 'billing_token_exp_ms_v1';
  static const _kQueue = 'billing_report_queue_v1';
  static const _kFreeMandate = 'billing_mandate_free_v1';
  static const _kTransMandate = 'billing_mandate_trans_v1';

  final Random _rnd = Random.secure();

  /// Идентификатор устройства: создаётся один раз и живёт в защищённом хранилище.
  Future<String> installId() async {
    final saved = await _storage.read(key: _kInstallId);
    if (saved != null && saved.length >= 6) return saved;
    final bytes = List<int>.generate(16, (_) => _rnd.nextInt(256));
    final id = _base32(bytes);
    await _storage.write(key: _kInstallId, value: id);
    return id;
  }

  String _base32(List<int> bytes) {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
    var buffer = 0, bits = 0;
    final out = StringBuffer();
    for (final b in bytes) {
      buffer = (buffer << 8) | b;
      bits += 8;
      while (bits >= 5) {
        out.write(alphabet[(buffer >> (bits - 5)) & 31]);
        bits -= 5;
      }
    }
    if (bits > 0) out.write(alphabet[(buffer << (5 - bits)) & 31]);
    return out.toString();
  }

  int get _tzOffsetMin => DateTime.now().timeZoneOffset.inMinutes;

  /// Запрос сессии: токен и талоны. Возвращает true, если сервер ответил.
  Future<bool> refresh() async {
    try {
      final id = await installId();
      final resp = await http
          .post(
            Uri.parse('$kBillingApiUrl/session'),
            headers: {'Content-Type': 'application/json'},
            body: jsonEncode({
              'installId': id,
              'tzOffsetMin': _tzOffsetMin,
              'platform': defaultTargetPlatform.name,
            }),
          )
          .timeout(const Duration(seconds: 15));
      if (resp.statusCode != 200) return false;
      final data = jsonDecode(resp.body) as Map<String, dynamic>;
      final token = data['token'] as String?;
      if (token == null || token.isEmpty) return false;
      await _storage.write(key: _kToken, value: token);
      await _storage.write(
        key: _kTokenExpMs,
        value: '${DateTime.now().millisecondsSinceEpoch + 11 * 3600 * 1000}',
      );
      final freeMandate = (data['free'] as Map?)?['mandate'] as String?;
      final transMandate = (data['trans'] as Map?)?['mandate'] as String?;
      if (freeMandate != null) {
        await _storage.write(key: _kFreeMandate, value: freeMandate);
      }
      if (transMandate != null) {
        await _storage.write(key: _kTransMandate, value: transMandate);
      }
      return true;
    } catch (e) {
      debugPrint('[billing] сессия не получена: $e');
      return false;
    }
  }

  /// Полезная нагрузка талона без проверки подписи.
  /// ВНИМАНИЕ: использовать только для показа остатка, не для доступа.
  Map<String, dynamic>? payloadOf(String? mandate) {
    if (mandate == null) return null;
    final parts = mandate.split('.');
    if (parts.length != 3) return null;
    try {
      final raw = base64Url.decode(base64Url.normalize(parts[1]));
      return jsonDecode(utf8.decode(raw)) as Map<String, dynamic>;
    } catch (e) {
      return null;
    }
  }

  Future<String?> freeMandate() => _storage.read(key: _kFreeMandate);
  Future<String?> transMandate() => _storage.read(key: _kTransMandate);

  /// Ставит отчёт в очередь. Отправляется пачкой при первой возможности.
  Future<void> enqueueUsage({int freeMs = 0, int transMs = 0}) async {
    if (freeMs <= 0 && transMs <= 0) return;
    final raw = await _storage.read(key: _kQueue);
    final list = raw == null ? <dynamic>[] : jsonDecode(raw) as List<dynamic>;
    list.add({
      'reportId': _reportId(),
      'freeMs': freeMs,
      'transMs': transMs,
      'at': DateTime.now().millisecondsSinceEpoch,
    });
    await _storage.write(key: _kQueue, value: jsonEncode(list));
  }

  String _reportId() {
    final r = List<int>.generate(8, (_) => _rnd.nextInt(256));
    return 'r-${r.map((b) => b.toRadixString(16).padLeft(2, '0')).join()}';
  }

  /// Отправляет накопленные отчёты. Ошибки не роняют приложение.
  Future<void> flush() async {
    final raw = await _storage.read(key: _kQueue);
    if (raw == null) return;
    List<dynamic> queue;
    try {
      queue = jsonDecode(raw) as List<dynamic>;
    } catch (e) {
      await _storage.delete(key: _kQueue);
      return;
    }
    if (queue.isEmpty) return;

    final token = await _storage.read(key: _kToken);
    if (token == null) {
      final ok = await refresh();
      if (!ok) return;
    }
    final useToken = await _storage.read(key: _kToken);
    if (useToken == null) return;

    final left = <dynamic>[];
    for (final item in queue) {
      final map = item as Map<String, dynamic>;
      final ok = await _sendReport(useToken, map);
      if (!ok) left.add(map);
    }
    if (left.isEmpty) {
      await _storage.delete(key: _kQueue);
    } else {
      await _storage.write(key: _kQueue, value: jsonEncode(left));
    }
  }

  // ---- Проверка талона ----

  /// Публичный ключ талонов (hex, 32 байта).
  static const String kMandatePublicKeyHex =
      '3aeb7079cb836825d5c245e661c50e5311561a6439412d2a26c6e4a629a9443f';

  static final Ed25519 _ed25519 = Ed25519();
  static List<int>? _pubKey;

  static List<int> _hexToBytes(String hex) {
    final out = <int>[];
    for (var i = 0; i + 1 < hex.length; i += 2) {
      out.add(int.parse(hex.substring(i, i + 2), radix: 16));
    }
    return out;
  }

  /// Проверяет подпись, срок и привязку к устройству.
  /// Возвращает содержимое талона или null, если талон негоден.
  Future<Map<String, dynamic>?> verifiedPayload(String? mandate) async {
    if (mandate == null) return null;
    final parts = mandate.split('.');
    if (parts.length != 3 || parts[0] != 'm1') return null;
    try {
      final message = utf8.encode('m1.${parts[1]}');
      final sig = base64Url.decode(base64Url.normalize(parts[2]));
      _pubKey ??= _hexToBytes(kMandatePublicKeyHex);
      final ok = await _ed25519.verify(
        message,
        signature: Signature(sig, publicKey: SimplePublicKey(_pubKey!, type: KeyPairType.ed25519)),
      );
      if (!ok) return null;
      final payload = payloadOf(mandate);
      if (payload == null) return null;
      final exp = payload['e'];
      if (exp is! int || exp < DateTime.now().millisecondsSinceEpoch) return null;
      if (payload['i'] != await installId()) return null;
      return payload;
    } catch (e) {
      debugPrint('[billing] талон не проверен: $e');
      return null;
    }
  }

  /// Сколько бесплатных миллисекунд осталось по проверенному талону.
  /// null — талона нет или он негоден (тогда решает локальный счётчик).
  Future<int?> freeLeftMs() async {
    final payload = await verifiedPayload(await _storage.read(key: _kFreeMandate));
    if (payload == null) return null;
    final allowance = (payload['fa'] as num?)?.toInt() ?? 0;
    final used = (payload['fu'] as num?)?.toInt() ?? 0;
    final pending = await _pendingMs(free: true);
    final left = allowance - used - pending;
    return left < 0 ? 0 : left;
  }

  /// Сколько часов тарифа можно потратить офлайн: min(остаток, потолок).
  Future<int?> transLeftMs() async {
    final payload = await verifiedPayload(await _storage.read(key: _kTransMandate));
    if (payload == null) return null;
    final total = payload['ta'];
    if (total == null) return null; // безлимит — не ограничиваем
    final used = (payload['tu'] as num?)?.toInt() ?? 0;
    final cap = (payload['cap'] as num?)?.toInt() ?? 0;
    final pending = await _pendingMs(free: false);
    final byBalance = (total as num).toInt() - used - pending;
    final left = byBalance < cap ? byBalance : cap;
    return left < 0 ? 0 : left;
  }

  Future<int> _pendingMs({required bool free}) async {
    final raw = await _storage.read(key: _kQueue);
    if (raw == null) return 0;
    try {
      final list = jsonDecode(raw) as List<dynamic>;
      var sum = 0;
      for (final item in list) {
        final map = item as Map<String, dynamic>;
        sum += ((free ? map['freeMs'] : map['transMs']) as num?)?.toInt() ?? 0;
      }
      return sum;
    } catch (e) {
      return 0;
    }
  }

  Future<bool> _sendReport(String token, Map<String, dynamic> item) async {
    for (final delaySec in <int>[0, 5, 15, 60]) {
      if (delaySec > 0) await Future.delayed(Duration(seconds: delaySec));
      try {
        final resp = await http
            .post(
              Uri.parse('$kBillingApiUrl/usage'),
              headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer $token',
              },
              body: jsonEncode({
                'reportId': item['reportId'],
                'freeMs': item['freeMs'] ?? 0,
                'transMs': item['transMs'] ?? 0,
                'tzOffsetMin': _tzOffsetMin,
              }),
            )
            .timeout(const Duration(seconds: 20));
        if (resp.statusCode == 200) return true;
        // 401 — токен протух, обновляем и пробуем ещё раз.
        if (resp.statusCode == 401) {
          if (await refresh()) {
            final t = await _storage.read(key: _kToken);
            if (t != null) token = t;
          }
        }
      } catch (e) {
        debugPrint('[billing] отчёт не ушёл: $e');
      }
    }
    return false;
  }
}
