// Cloudflare Worker: приём уведомлений ЮKassa и автоматическая выдача Pro.
//
// Переменные окружения (Cloudflare → Worker → Settings → Variables and Secrets):
//   YOOKASSA_SHOP_ID      — shopId магазина
//   YOOKASSA_SECRET_KEY   — секретный ключ ЮKassa (secret)
//   FIREBASE_PROJECT_ID   — databasekdenneonstudio
//   FIREBASE_CLIENT_EMAIL — client_email из JSON сервисного аккаунта
//   FIREBASE_PRIVATE_KEY  — private_key из JSON (можно с \n)
//
// URL в ЮKassa: Интеграция → HTTP-уведомления → этот Worker, событие payment.succeeded.

export default {
    async fetch(request, env) {
        const url = new URL(request.url);

        // Ручной/автоматический запуск проверки платежей из браузера после оплаты
        if (request.method === 'GET' && url.searchParams.get('run') === '1') {
            await processRecentPayments(env);
            return new Response('done', {
                status: 200,
                headers: { 'Access-Control-Allow-Origin': '*' }
            });
        }

        if (request.method !== 'POST') {
            return new Response('YooKassa webhook is running', { status: 200 });
        }

        let event;
        try {
            event = await request.json();
        } catch (e) {
            return new Response('bad json', { status: 400 });
        }

        if (event.event !== 'payment.succeeded') {
            return new Response('ignored', { status: 200 });
        }

        const paymentId = event.object && event.object.id;
        if (!paymentId) {
            console.log('Нет id платежа в уведомлении');
            return new Response('no payment id', { status: 400 });
        }
        console.log('Уведомление:', event.event, 'платёж', paymentId);

        try {
            // Проверяем платёж напрямую в API ЮKassa (уведомлению не доверяем)
            const payment = await fetchPayment(env, paymentId);
            console.log('Статус платежа:', payment && payment.status);
            if (!payment || payment.status !== 'succeeded') {
                return new Response('not paid', { status: 200 });
            }

            const email = getEmail(payment);
            const uid = getUid(payment);
            console.log('Email из платежа:', email || '(нет)', '| uid:', uid || '(нет)');
            if (!email && !uid) {
                console.log('Не удалось определить покупателя. description:', payment.description || '');
                return new Response('no identity in payment', { status: 200 });
            }

            const token = await getAccessToken(env);

            let doc = null;
            if (uid) {
                doc = await getUserDocById(token, env, uid);
            }
            if (!doc && email) {
                doc = await findUserByEmail(token, env, email);
            }
            console.log('Пользователь:', doc ? doc.name : 'не найден');
            if (!doc) {
                return new Response('user not found', { status: 200 });
            }

            await setProApp(token, env, doc.name.split('/').pop(), getAppId(payment), true);
            console.log('Pro выдан:', doc.name, 'приложение:', getAppId(payment));
            await addNotification(token, env, doc, email);
            await markPaymentProcessed(token, env, paymentId, 'ok', email || uid);

            return new Response('ok', { status: 200 });
        } catch (e) {
            console.log('ОШИБКА:', e && e.message);
            return new Response('error: ' + e.message, { status: 500 });
        }
    },

    // Резервная проверка по расписанию (Cron Trigger): не зависит от HTTP-уведомлений
    async scheduled(event, env, ctx) {
        ctx.waitUntil(processRecentPayments(env));
    }
};

// Проверяет успешные платежи за последние сутки и выдаёт Pro тем, кому ещё не выдали
async function processRecentPayments(env) {
    try {
        const token = await getAccessToken(env);
        const auth = btoa(env.YOOKASSA_SHOP_ID + ':' + env.YOOKASSA_SECRET_KEY);
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const url = 'https://api.yookassa.ru/v3/payments?status=succeeded&limit=100&created_at_gte=' +
            encodeURIComponent(since);
        const res = await fetch(url, { headers: { Authorization: 'Basic ' + auth } });
        if (!res.ok) {
            console.log('Не удалось получить платежи:', res.status);
            return;
        }
        const data = await res.json();
        const items = data.items || [];

        // Берём только платежи, по которым можно определить покупателя,
        // и не больше 10 за запуск — иначе упираемся в лимит запросов Cloudflare.
        const processable = items.filter(function (payment) {
            return getEmail(payment) || getUid(payment);
        }).slice(0, 10);

        console.log('Проверка платежей:', items.length, '| к обработке:', processable.length);

        for (const payment of processable) {
            await processPaymentIfNeeded(token, env, payment);
        }
    } catch (e) {
        console.log('ОШИБКА планировщика:', e && e.message);
    }
}

async function processPaymentIfNeeded(token, env, payment) {
    const id = payment.id;
    if (!id) return;
    if (await isPaymentProcessed(token, env, id)) return;

    const email = getEmail(payment);
    const uid = getUid(payment);
    if (!email && !uid) {
        console.log('Платёж', id, 'без email и uid');
        await markPaymentProcessed(token, env, id, 'no-identity', '');
        return;
    }

    let doc = null;
    if (uid) doc = await getUserDocById(token, env, uid);
    if (!doc && email) doc = await findUserByEmail(token, env, email);
    if (!doc) {
        console.log('Пользователь не найден:', email || uid);
        await markPaymentProcessed(token, env, id, 'no-user', email || uid);
        return;
    }

    await setProApp(token, env, doc.name.split('/').pop(), getAppId(payment), true);
    await addNotification(token, env, doc, email);
    await markPaymentProcessed(token, env, id, 'ok', email || uid);
    console.log('Pro выдан по платежу', id, 'для', email || uid, 'приложение:', getAppId(payment));
}

async function isPaymentProcessed(token, env, id) {
    const url = 'https://firestore.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID +
        '/databases/(default)/documents/paymentLog/' + encodeURIComponent(id);
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    return res.ok;
}

async function markPaymentProcessed(token, env, id, status, email) {
    try {
        const url = 'https://firestore.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID +
            '/databases/(default)/documents/paymentLog/' + encodeURIComponent(id);
        await fetch(url, {
            method: 'PATCH',
            headers: {
                Authorization: 'Bearer ' + token,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                fields: {
                    status: { stringValue: status },
                    email: { stringValue: email || '' },
                    createdAt: { integerValue: String(Date.now()) }
                }
            })
        });
    } catch (e) {
        console.log('Не удалось записать paymentLog:', e && e.message);
    }
}

async function fetchPayment(env, id) {
    const auth = btoa(env.YOOKASSA_SHOP_ID + ':' + env.YOOKASSA_SECRET_KEY);
    const res = await fetch('https://api.yookassa.ru/v3/payments/' + encodeURIComponent(id), {
        headers: { Authorization: 'Basic ' + auth }
    });
    if (!res.ok) throw new Error('YooKassa API ' + res.status);
    return res.json();
}

function getEmail(payment) {
    if (payment.receipt && payment.receipt.customer && payment.receipt.customer.email) {
        return payment.receipt.customer.email;
    }
    if (payment.metadata && payment.metadata.email) {
        return payment.metadata.email;
    }
    return '';
}

// UID пользователя передаётся в описании платежа: "Pro uid=<uid>"
function getUid(payment) {
    const description = String(payment.description || '');
    const match = description.match(/uid=([A-Za-z0-9]+)/);
    return match ? match[1] : '';
}

async function getUserDocById(token, env, uid) {
    const name = 'projects/' + env.FIREBASE_PROJECT_ID +
        '/databases/(default)/documents/users/' + uid;
    const res = await fetch('https://firestore.googleapis.com/v1/' + name, {
        headers: { Authorization: 'Bearer ' + token }
    });
    if (!res.ok) return null;
    return await res.json();
}

function pemToArrayBuffer(pem) {
    const clean = String(pem)
        .replace(/\\n/g, '\n')
        .replace('-----BEGIN PRIVATE KEY-----', '')
        .replace('-----END PRIVATE KEY-----', '')
        .replace(/\s+/g, '');
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
}

function base64urlFromString(str) {
    const b64 = btoa(unescape(encodeURIComponent(str)));
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlFromBuffer(buf) {
    let binary = '';
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function getAccessToken(env) {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const payload = {
        iss: env.FIREBASE_CLIENT_EMAIL,
        scope: 'https://www.googleapis.com/auth/datastore',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600
    };

    const unsigned = base64urlFromString(JSON.stringify(header)) + '.' + base64urlFromString(JSON.stringify(payload));
    const key = await crypto.subtle.importKey(
        'pkcs8',
        pemToArrayBuffer(env.FIREBASE_PRIVATE_KEY),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const signature = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        key,
        new TextEncoder().encode(unsigned)
    );
    const jwt = unsigned + '.' + base64urlFromBuffer(signature);

    const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: jwt
        })
    });
    const data = await res.json();
    if (!data.access_token) throw new Error('Google token: ' + JSON.stringify(data));
    return data.access_token;
}

async function findUserByEmail(token, env, email) {
    const url = 'https://firestore.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID +
        '/databases/(default)/documents:runQuery';
    const body = {
        structuredQuery: {
            from: [{ collectionId: 'users' }],
            where: {
                fieldFilter: {
                    field: { fieldPath: 'email' },
                    op: 'EQUAL',
                    value: { stringValue: email }
                }
            },
            limit: 1
        }
    };
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
    });
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new Error('Firestore query: ' + JSON.stringify(rows));
    const row = rows.find(function (r) { return r.document; });
    return row ? row.document : null;
}

const DEFAULT_APP_ID = 'cursor-buddy';

// Приложение берётся из описания платежа: "app=cursor-buddy"
function getAppId(payment) {
    const match = String(payment.description || '').match(/app=([a-z0-9-]+)/);
    return match ? match[1] : DEFAULT_APP_ID;
}

async function setProApp(token, env, uid, appId, isPro) {
    const url = 'https://firestore.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID +
        '/databases/(default)/documents/users/' + uid + '/proApps/' + encodeURIComponent(appId);
    const fields = {
        active: { booleanValue: !!isPro }
    };
    if (isPro) {
        fields.since = { integerValue: String(Date.now()) };
        fields.source = { stringValue: 'yookassa' };
    }
    const res = await fetch(url, {
        method: 'PATCH',
        headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ fields: fields })
    });
    if (!res.ok) throw new Error('Firestore update ' + res.status);
}

async function addNotification(token, env, doc, email) {
    try {
        const uid = doc.name.split('/').pop();
        const url = 'https://firestore.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID +
            '/databases/(default)/documents/notifications';
        await fetch(url, {
            method: 'POST',
            headers: {
                Authorization: 'Bearer ' + token,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                fields: {
                    uid: { stringValue: uid },
                    type: { stringValue: 'payment' },
                    text: { stringValue: 'Оплата получена, Pro активирован для «Курсора компаньон». Спасибо!' },
                    modTitle: { stringValue: 'Курсор компаньон Pro' },
                    read: { booleanValue: false },
                    createdAt: { integerValue: String(Date.now()) }
                }
            })
        });
    } catch (e) {
        // Уведомление не критично
    }
}
