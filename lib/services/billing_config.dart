// Адрес биллинг-воркера.
//
// Значение по умолчанию задано прямо здесь, чтобы ни одна сборка не осталась
// без проверки оплаты: раньше адрес приходил только параметром сборки, и в
// Android-сборках его не было — проверка молча выключалась.
// Переопределяется через --dart-define=BILLING_API_URL=...
const String kDefaultBillingApiUrl =
    'https://billing-api.pesnagoda77.workers.dev';

const String kBillingApiUrl = String.fromEnvironment(
  'BILLING_API_URL',
  defaultValue: kDefaultBillingApiUrl,
);
