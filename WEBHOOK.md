# Автоматическая выдача Pro после оплаты

Сайт статичный (GitHub Pages), поэтому сам он не узнаёт об оплате. Чтобы Pro включался
автоматически, нужен маленький серверный обработчик — Cloudflare Worker (бесплатный тариф).

Схема: ЮKassa → HTTP-уведомление → Worker → Firestore (`users/{uid}.pro = true`).

## 1. Сервисный аккаунт Firebase

1. Firebase Console → ⚙ Project settings → **Service accounts**.
2. **Generate new private key** → скачается JSON.
3. Из него понадобятся:
   - `project_id`
   - `client_email`
   - `private_key`

Файл никому не отправляйте и не коммитьте в репозиторий.

## 2. Worker в Cloudflare

1. Зарегистрируйтесь на cloudflare.com (бесплатно).
2. **Workers & Pages → Create → Worker**.
3. Вставьте код из `worker/yookassa-webhook.js` (кнопка Edit code), сохраните и задеплойте.
4. Скопируйте адрес вида `https://имя.ваш-аккаунт.workers.dev`.

## 3. Переменные окружения Worker

Worker → **Settings → Variables and Secrets** → добавьте:

| Имя | Значение | Тип |
|---|---|---|
| `YOOKASSA_SHOP_ID` | shopId магазина (1438846) | Text |
| `YOOKASSA_SECRET_KEY` | секретный ключ ЮKassa | Secret |
| `FIREBASE_PROJECT_ID` | `databasekdenneonstudio` | Text |
| `FIREBASE_CLIENT_EMAIL` | `client_email` из JSON | Text |
| `FIREBASE_PRIVATE_KEY` | `private_key` из JSON (целиком, с `\n`) | Secret |

После добавления нажмите **Deploy**.

## 4. Уведомления в ЮKassa

1. Личный кабинет ЮKassa → **Интеграция → HTTP-уведомления**.
2. URL: адрес Worker из шага 2.
3. Событие: **payment.succeeded** (можно добавить `payment.canceled`).
4. Сохраните.

## 5. Проверка

1. Оформите тестовую оплату на 1 ₽ под своим аккаунтом.
2. ЮKassa пришлёт уведомление → Worker проверит платёж через API → поставит `pro: true`
   у пользователя с тем же email, что указан при оплате.
3. В профиле появится «⭐ Pro активен», в уведомлениях — сообщение об активации.

Если Pro не появился:

- Worker → **Logs** — там будет причина (`user not found`, `no email`, ошибка токена).
- Проверьте, что при оплате указан тот же email, что в аккаунте сайта.
- Проверьте, что сервисному аккаунту разрешён Firestore (роль Editor или Firebase Admin).

## Ограничения

- ЮKassa не подписывает уведомления, поэтому Worker не доверяет телу запроса:
  он заново запрашивает платёж по `id` через API и проверяет статус `succeeded`.
- Один товар — «Курсор компаньон Pro». Если товаров станет больше, добавьте проверку
  `payment.description` или `metadata`.
