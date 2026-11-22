// Проверка талона с живого сервера: запрашиваем /session и проверяем подпись.
// Запуск: dart run tool/check_mandate.dart
import 'dart:convert';

import 'package:cryptography/cryptography.dart';
import 'package:http/http.dart' as http;

const String kBase = 'https://billing-api.pesnagoda77.workers.dev';
const String kPubHex =
    '3aeb7079cb836825d5c245e661c50e5311561a6439412d2a26c6e4a629a9443f';

List<int> hexToBytes(String hex) {
  final out = <int>[];
  for (var i = 0; i + 1 < hex.length; i += 2) {
    out.add(int.parse(hex.substring(i, i + 2), radix: 16));
  }
  return out;
}

Future<void> main() async {
  final installId = 'checkmandate${DateTime.now().millisecondsSinceEpoch % 100000}';
  final resp = await http.post(
    Uri.parse('$kBase/session'),
    headers: {'Content-Type': 'application/json'},
    body: jsonEncode({'installId': installId, 'tzOffsetMin': 180}),
  );
  print('session: ${resp.statusCode}');
  final data = jsonDecode(resp.body) as Map<String, dynamic>;
  final mandate = (data['free'] as Map?)?['mandate'] as String?;
  if (mandate == null) {
    print('талона нет');
    return;
  }
  final parts = mandate.split('.');
  final message = utf8.encode('m1.${parts[1]}');
  final sig = base64Url.decode(base64Url.normalize(parts[2]));
  final alg = Ed25519();
  final ok = await alg.verify(
    message,
    signature: Signature(sig,
        publicKey: SimplePublicKey(hexToBytes(kPubHex), type: KeyPairType.ed25519)),
  );
  final payload = jsonDecode(
      utf8.decode(base64Url.decode(base64Url.normalize(parts[1])))) as Map<String, dynamic>;
  print('подпись верна: $ok');
  print('installId в талоне: ${payload['i']}');
  print('норма: ${payload['fa']} мс, израсходовано: ${payload['fu']}');
  final exp = DateTime.fromMillisecondsSinceEpoch(payload['e'] as int);
  print('до: $exp');
}
