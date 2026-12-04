require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const webpush = require('web-push');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  options: '-c timezone=Asia/Tokyo'
});

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.set('trust proxy', 1);

app.use(session({
  store: new pgSession({
    pool: pool,
    createTableIfMissing: true
  }),
  secret: process.env.SESSION_SECRET || 'calm-board-secret-key-2026',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax'
  }
}));

let vapidPublicKey = '';

async function initDB() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS app_config (
        key VARCHAR(50) PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(20) UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        notifications_enabled BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS threads (
        id SERIAL PRIMARY KEY,
        title VARCHAR(20) NOT NULL,
        author_name VARCHAR(20) NOT NULL,
        creator_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        is_private BOOLEAN DEFAULT FALSE,
        room_code VARCHAR(10),
        is_readonly BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS comments (
        id SERIAL PRIMARY KEY,
        thread_id INTEGER REFERENCES threads(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        author_name VARCHAR(20) NOT NULL,
        content TEXT,
        image_data TEXT,
        is_deleted BOOLEAN DEFAULT FALSE,
        deleted_by_host BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS likes (
        id SERIAL PRIMARY KEY,
        comment_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        UNIQUE(comment_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        endpoint TEXT UNIQUE NOT NULL,
        subscription_json TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS thread_blocks (
        id SERIAL PRIMARY KEY,
        thread_id INTEGER REFERENCES threads(id) ON DELETE CASCADE,
        blocked_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(thread_id, blocked_user_id)
      );
    `);

    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS notifications_enabled BOOLEAN DEFAULT TRUE;
      ALTER TABLE threads ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
      ALTER TABLE comments ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT FALSE;
      ALTER TABLE comments ADD COLUMN IF NOT EXISTS deleted_by_host BOOLEAN DEFAULT FALSE;
    `);

    const pubRes = await client.query("SELECT value FROM app_config WHERE key = 'vapid_public'");
    const privRes = await client.query("SELECT value FROM app_config WHERE key = 'vapid_private'");

    let publicKey, privateKey;
    if (pubRes.rows.length > 0 && privRes.rows.length > 0) {
      publicKey = pubRes.rows[0].value;
      privateKey = privRes.rows[0].value;
    } else {
      const keys = webpush.generateVAPIDKeys();
      publicKey = keys.publicKey;
      privateKey = keys.privateKey;
      await client.query("INSERT INTO app_config (key, value) VALUES ('vapid_public', $1), ('vapid_private', $2)", [publicKey, privateKey]);
    }

    vapidPublicKey = publicKey;
    webpush.setVapidDetails('mailto:admin@quietboard.example.com', publicKey, privateKey);

    console.log('データベース（PostgreSQL / Aiven）とプッシュ通知設定の初期化が完了しました');
  } catch (err) {
    console.error('DB初期化エラー:', err);
  } finally {
    client.release();
  }
}
initDB();

function requireAuth(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({ error: 'ログインが必要です' });
  }
  next();
}

function generateRoomCode() {
  return Math.floor(1000 + Math.random() * 9000).toString();
}

// ユーザー名バリデーション（最大20文字・半角/全角空白禁止）
function validateUsername(username) {
  if (typeof username !== 'string' || username.length === 0) {
    return 'ユーザー名を入力してください';
  }
  if (/[\s\u3000]/.test(username)) {
    return 'ユーザー名に空白（半角・全角スペース）は使用できません';
  }
  if ([...username].length > 20) {
    return 'ユーザー名は20文字以内で入力してください';
  }
  return null;
}

async function sendPushNotifications(targetUserIds, payloadObj) {
  if (!targetUserIds || targetUserIds.length === 0) return;
  try {
    const subsRes = await pool.query(`
      SELECT ps.id, ps.subscription_json
      FROM push_subscriptions ps
      JOIN users u ON ps.user_id = u.id
      WHERE ps.user_id = ANY($1::int[]) AND u.notifications_enabled = TRUE
    `, [targetUserIds]);

    const payloadStr = JSON.stringify(payloadObj);

    for (const row of subsRes.rows) {
      try {
        const sub = JSON.parse(row.subscription_json);
        await webpush.sendNotification(sub, payloadStr);
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [row.id]);
        }
      }
    }
  } catch (err) {
    console.error('プッシュ通知送信エラー:', err);
  }
}

// ==========================================
// 認証・アカウント設定API
// ==========================================

app.get('/api/me', async (req, res) => {
  if (!req.session.userId) {
    return res.json({ loggedIn: false });
  }
  try {
    const userRes = await pool.query('SELECT id, username, notifications_enabled FROM users WHERE id = $1', [req.session.userId]);
    if (userRes.rows.length === 0) {
      req.session.destroy();
      return res.json({ loggedIn: false });
    }
    res.json({
      loggedIn: true,
      userId: userRes.rows[0].id,
      username: userRes.rows[0].username,
      notificationsEnabled: userRes.rows[0].notifications_enabled
    });
  } catch {
    res.json({ loggedIn: false });
  }
});

app.post('/api/register', async (req, res) => {
  const { username, password } = req.body;
  if (!password || password.trim() === '') {
    return res.status(400).json({ error: 'ユーザー名とパスワードは必須です' });
  }
  const usernameError = validateUsername(username);
  if (usernameError) {
    return res.status(400).json({ error: usernameError });
  }

  try {
    const hashed = await bcrypt.hash(password, 10);
    const result = await pool.query(
      'INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING id, username, notifications_enabled',
      [username, hashed]
    );
    req.session.userId = result.rows[0].id;
    req.session.username = result.rows[0].username;
    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'そのユーザー名は既に使用されています' });
    }
    res.status(500).json({ error: '登録中にエラーが発生しました' });
  }
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'ユーザー名とパスワードを入力してください' });
  }
  if (/[\s\u3000]/.test(username)) {
    return res.status(400).json({ error: 'ユーザー名に空白（半角・全角スペース）は使用できません' });
  }

  try {
    const result = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'ユーザー名またはパスワードが間違っています' });
    }
    const user = result.rows[0];
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      return res.status(401).json({ error: 'ユーザー名またはパスワードが間違っています' });
    }
    req.session.userId = user.id;
    req.session.username = user.username;
    res.json({
      success: true,
      user: { id: user.id, username: user.username, notifications_enabled: user.notifications_enabled }
    });
  } catch (err) {
    res.status(500).json({ error: 'ログイン中にエラーが発生しました' });
  }
});

app.post('/api/logout', (req, res) => {
  req.session.destroy();
  res.json({ success: true });
});

app.post('/api/account/password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword || newPassword.trim() === '') {
    return res.status(400).json({ error: '現在のパスワードと新しいパスワードを入力してください' });
  }
  try {
    const userRes = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.session.userId]);
    if (userRes.rows.length === 0) return res.status(404).json({ error: 'ユーザーが見つかりません' });

    const match = await bcrypt.compare(currentPassword, userRes.rows[0].password_hash);
    if (!match) {
      return res.status(400).json({ error: '現在のパスワードが一致しません' });
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [newHash, req.session.userId]);

    req.session.destroy(() => {
      res.json({ success: true });
    });
  } catch (err) {
    res.status(500).json({ error: 'パスワードの変更に失敗しました' });
  }
});

app.delete('/api/account', requireAuth, async (req, res) => {
  const userId = req.session.userId;
  try {
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    req.session.destroy(() => {
      res.json({ success: true });
    });
  } catch (err) {
    res.status(500).json({ error: 'アカウントの削除に失敗しました' });
  }
});

// ==========================================
// プッシュ通知設定・購読API
// ==========================================

app.get('/api/push/vapid-public-key', requireAuth, (req, res) => {
  res.json({ publicKey: vapidPublicKey });
});

app.post('/api/push/subscribe', requireAuth, async (req, res) => {
  const { subscription } = req.body;
  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({ error: '不正な購読データです' });
  }
  try {
    await pool.query(`
      INSERT INTO push_subscriptions (user_id, endpoint, subscription_json)
      VALUES ($1, $2, $3)
      ON CONFLICT (endpoint) DO UPDATE SET user_id = $1, subscription_json = $3
    `, [req.session.userId, subscription.endpoint, JSON.stringify(subscription)]);

    await pool.query('UPDATE users SET notifications_enabled = TRUE WHERE id = $1', [req.session.userId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: '通知の登録に失敗しました' });
  }
});

app.post('/api/push/toggle', requireAuth, async (req, res) => {
  const { enabled } = req.body;
  try {
    await pool.query('UPDATE users SET notifications_enabled = $1 WHERE id = $2', [!!enabled, req.session.userId]);
    if (!enabled) {
      await pool.query('DELETE FROM push_subscriptions WHERE user_id = $1', [req.session.userId]);
    }
    res.json({ success: true, enabled: !!enabled });
  } catch (err) {
    res.status(500).json({ error: '通知設定の更新に失敗しました' });
  }
});

// ==========================================
// スレッドAPI
// ==========================================

app.get('/api/threads', requireAuth, async (req, res) => {
  try {
    // ブロック済みユーザーのコメントは件数からも除外（作成者本人を除く）
    const result = await pool.query(`
      SELECT 
        t.id, t.title, t.author_name, t.creator_id, t.is_private, t.is_readonly, 
        t.created_at, COALESCE(t.updated_at, t.created_at) as updated_at,
        CASE WHEN t.creator_id = $1 THEN t.room_code ELSE NULL END as room_code,
        COUNT(DISTINCT CASE 
          WHEN t.creator_id = $1 OR c_blk.id IS NULL THEN c.id 
          ELSE NULL 
        END)::int as comment_count,
        BOOL_OR(tb.id IS NOT NULL) as is_blocked
      FROM threads t
      LEFT JOIN comments c ON t.id = c.thread_id
      LEFT JOIN thread_blocks c_blk ON c.thread_id = c_blk.thread_id AND c.user_id = c_blk.blocked_user_id
      LEFT JOIN thread_blocks tb ON t.id = tb.thread_id AND tb.blocked_user_id = $1
      GROUP BY t.id
      ORDER BY BOOL_OR(tb.id IS NOT NULL) ASC, COALESCE(t.updated_at, t.created_at) DESC
    `, [req.session.userId]);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'スレッド一覧の取得に失敗しました' });
  }
});

app.post('/api/threads', requireAuth, async (req, res) => {
  const { title, authorName, isPrivate } = req.body;
  if (!title || !authorName || title.trim() === '' || authorName.trim() === '') {
    return res.status(400).json({ error: 'タイトルとスレ主名は必須です' });
  }
  const trimmedTitle = title.trim();
  const trimmedAuthor = authorName.trim();

  if ([...trimmedTitle].length > 20) {
    return res.status(400).json({ error: 'スレッドタイトルは20文字以内で入力してください' });
  }
  if ([...trimmedAuthor].length > 20) {
    return res.status(400).json({ error: 'スレ主名は20文字以内で入力してください' });
  }

  const roomCode = isPrivate ? generateRoomCode() : null;
  try {
    const result = await pool.query(
      `INSERT INTO threads (title, author_name, creator_id, is_private, room_code, updated_at)
       VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP) RETURNING *`,
      [trimmedTitle, trimmedAuthor, req.session.userId, !!isPrivate, roomCode]
    );
    const newThread = result.rows[0];

    if (!isPrivate) {
      const usersRes = await pool.query('SELECT id FROM users WHERE id != $1', [req.session.userId]);
      const targetIds = usersRes.rows.map(r => r.id);
      sendPushNotifications(targetIds, {
        title: '新しいスレッドが作成されました',
        body: `「${newThread.title}」（スレ主: 👑${newThread.author_name}）`,
        tag: `thread-${newThread.id}`,
        threadId: newThread.id
      });
    }

    res.json(newThread);
  } catch (err) {
    res.status(500).json({ error: 'スレッドの作成に失敗しました' });
  }
});

app.get('/api/threads/:id', requireAuth, async (req, res) => {
  const threadId = req.params.id;
  const inputCode = req.query.code;

  try {
    const threadRes = await pool.query('SELECT * FROM threads WHERE id = $1', [threadId]);
    if (threadRes.rows.length === 0) {
      return res.status(404).json({ error: 'スレッドが見つかりません' });
    }
    const thread = threadRes.rows[0];

    const blockCheck = await pool.query(
      'SELECT id FROM thread_blocks WHERE thread_id = $1 AND blocked_user_id = $2',
      [threadId, req.session.userId]
    );
    if (blockCheck.rows.length > 0) {
      return res.status(403).json({ error: 'このスレッドへのアクセスは制限されています', blocked: true });
    }

    if (thread.is_private && thread.creator_id !== req.session.userId) {
      if (thread.room_code !== inputCode) {
        return res.status(403).json({ error: '部屋番号が正しくありません', requireCode: true });
      }
    }

    const isCreator = thread.creator_id === req.session.userId;

    // 作成者以外にはブロック済みユーザーのコメントを非表示にする
    const commentsRes = await pool.query(`
      SELECT 
        c.id, c.thread_id, c.user_id, c.author_name, c.content, c.image_data,
        c.is_deleted, c.deleted_by_host, c.created_at,
        COUNT(DISTINCT l.id)::int as like_count,
        BOOL_OR(l.user_id = $1) as is_liked
      FROM comments c
      LEFT JOIN likes l ON c.id = l.comment_id
      LEFT JOIN thread_blocks tb ON c.thread_id = tb.thread_id AND c.user_id = tb.blocked_user_id
      WHERE c.thread_id = $2
        AND ($3::boolean = TRUE OR tb.id IS NULL)
      GROUP BY c.id
      ORDER BY c.created_at ASC, c.id ASC
    `, [req.session.userId, threadId, isCreator]);

    let blockedUsers = [];
    if (isCreator) {
      const blockedRes = await pool.query(`
        SELECT u.id, u.username
        FROM thread_blocks tb
        JOIN users u ON tb.blocked_user_id = u.id
        WHERE tb.thread_id = $1
        ORDER BY tb.created_at DESC
      `, [threadId]);
      blockedUsers = blockedRes.rows;
    } else {
      delete thread.room_code;
    }

    res.json({
      thread,
      comments: commentsRes.rows,
      currentUserId: req.session.userId,
      blockedUsers
    });
  } catch (err) {
    res.status(500).json({ error: 'スレッドの読み込みに失敗しました' });
  }
});

app.post('/api/threads/:id/block', requireAuth, async (req, res) => {
  const threadId = req.params.id;
  const { targetUserId } = req.body;

  if (!targetUserId) {
    return res.status(400).json({ error: '対象ユーザーが指定されていません' });
  }

  try {
    const threadRes = await pool.query('SELECT creator_id FROM threads WHERE id = $1', [threadId]);
    if (threadRes.rows.length === 0) return res.status(404).json({ error: 'スレッドが見つかりません' });

    if (threadRes.rows[0].creator_id !== req.session.userId) {
      return res.status(403).json({ error: 'ブロック権限がありません' });
    }

    if (Number(targetUserId) === req.session.userId) {
      return res.status(400).json({ error: '自分自身はブロックできません' });
    }

    await pool.query(
      'INSERT INTO thread_blocks (thread_id, blocked_user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [threadId, targetUserId]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'ブロック処理に失敗しました' });
  }
});

app.delete('/api/threads/:id/block/:userId', requireAuth, async (req, res) => {
  const { id: threadId, userId: targetUserId } = req.params;
  try {
    const threadRes = await pool.query('SELECT creator_id FROM threads WHERE id = $1', [threadId]);
    if (threadRes.rows.length === 0) return res.status(404).json({ error: 'スレッドが見つかりません' });

    if (threadRes.rows[0].creator_id !== req.session.userId) {
      return res.status(403).json({ error: '権限がありません' });
    }

    await pool.query(
      'DELETE FROM thread_blocks WHERE thread_id = $1 AND blocked_user_id = $2',
      [threadId, targetUserId]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'ブロック解除に失敗しました' });
  }
});

app.patch('/api/threads/:id/readonly', requireAuth, async (req, res) => {
  const threadId = req.params.id;
  try {
    const threadRes = await pool.query('SELECT * FROM threads WHERE id = $1', [threadId]);
    if (threadRes.rows.length === 0) return res.status(404).json({ error: '見つかりません' });
    if (threadRes.rows[0].creator_id !== req.session.userId) {
      return res.status(403).json({ error: '権限がありません' });
    }

    const newState = !threadRes.rows[0].is_readonly;
    await pool.query('UPDATE threads SET is_readonly = $1 WHERE id = $2', [newState, threadId]);
    res.json({ success: true, is_readonly: newState });
  } catch (err) {
    res.status(500).json({ error: '設定の変更に失敗しました' });
  }
});

// スレッド削除（作成者のみ・通知は送信しない）
app.delete('/api/threads/:id', requireAuth, async (req, res) => {
  const threadId = req.params.id;
  try {
    const result = await pool.query(
      'DELETE FROM threads WHERE id = $1 AND creator_id = $2 RETURNING id',
      [threadId, req.session.userId]
    );
    if (result.rows.length === 0) {
      return res.status(403).json({ error: '削除権限がないか、スレッドが存在しません' });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'スレッドの削除に失敗しました' });
  }
});

// ==========================================
// コメント・いいねAPI
// ==========================================

app.post('/api/threads/:id/comments', requireAuth, async (req, res) => {
  const threadId = req.params.id;
  const { content, imageData } = req.body;

  if ((!content || content.trim() === '') && !imageData) {
    return res.status(400).json({ error: 'コメントまたは画像を入力してください' });
  }

  try {
    const threadRes = await pool.query('SELECT * FROM threads WHERE id = $1', [threadId]);
    if (threadRes.rows.length === 0) return res.status(404).json({ error: 'スレッドが見つかりません' });
    const thread = threadRes.rows[0];

    const blockCheck = await pool.query(
      'SELECT id FROM thread_blocks WHERE thread_id = $1 AND blocked_user_id = $2',
      [threadId, req.session.userId]
    );
    if (blockCheck.rows.length > 0) {
      return res.status(403).json({ error: 'このスレッドへの書き込みは制限されています', blocked: true });
    }

    if (thread.is_readonly) {
      return res.status(403).json({ error: 'このスレッドは現在閲覧モードのため書き込みできません' });
    }

    const insertRes = await pool.query(
      `INSERT INTO comments (thread_id, user_id, author_name, content, image_data)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [threadId, req.session.userId, req.session.username, content ? content.trim() : '', imageData || null]
    );
    const newCommentId = insertRes.rows[0].id;

    await pool.query('UPDATE threads SET updated_at = CURRENT_TIMESTAMP WHERE id = $1', [threadId]);

    // 通知対象：スレッド作成者 ＋ 過去コメント参加者（投稿者自身とブロック済みユーザーは除外）
    const participantsRes = await pool.query(`
      SELECT DISTINCT c.user_id 
      FROM comments c
      LEFT JOIN thread_blocks tb ON c.thread_id = tb.thread_id AND c.user_id = tb.blocked_user_id
      WHERE c.thread_id = $1 AND c.user_id != $2 AND tb.id IS NULL
    `, [threadId, req.session.userId]);

    const targetSet = new Set(participantsRes.rows.map(r => r.user_id));
    if (thread.creator_id !== req.session.userId) {
      targetSet.add(thread.creator_id);
    }

    sendPushNotifications(Array.from(targetSet), {
      title: `「${thread.title}」`,
      body: `${req.session.username}が新しいメッセージを投稿されました`,
      tag: `comment-${newCommentId}`,
      threadId: thread.id
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'コメントの投稿に失敗しました' });
  }
});

// コメント削除（ホストが他人のコメントを削除した場合のみ deleted_by_host = TRUE）
app.delete('/api/comments/:id', requireAuth, async (req, res) => {
  const commentId = req.params.id;
  try {
    const checkRes = await pool.query(`
      SELECT c.user_id as comment_user_id, t.creator_id as thread_creator_id
      FROM comments c
      JOIN threads t ON c.thread_id = t.id
      WHERE c.id = $1
    `, [commentId]);

    if (checkRes.rows.length === 0) {
      return res.status(404).json({ error: 'コメントが見つかりません' });
    }

    const { comment_user_id, thread_creator_id } = checkRes.rows[0];
    const isHost = req.session.userId === thread_creator_id;
    const isSelf = req.session.userId === comment_user_id;

    if (!isSelf && !isHost) {
      return res.status(403).json({ error: 'このコメントを削除する権限がありません' });
    }

    const deletedByHost = isHost && !isSelf;

    await pool.query(
      'UPDATE comments SET is_deleted = TRUE, deleted_by_host = $1, content = NULL, image_data = NULL WHERE id = $2',
      [deletedByHost, commentId]
    );

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'コメントの削除に失敗しました' });
  }
});

app.post('/api/comments/:id/like', requireAuth, async (req, res) => {
  const commentId = req.params.id;
  const userId = req.session.userId;

  try {
    const blockCheck = await pool.query(`
      SELECT tb.id FROM thread_blocks tb
      JOIN comments c ON c.thread_id = tb.thread_id
      WHERE c.id = $1 AND tb.blocked_user_id = $2
    `, [commentId, userId]);
    if (blockCheck.rows.length > 0) {
      return res.status(403).json({ error: 'アクセスが制限されています' });
    }

    const existing = await pool.query(
      'SELECT id FROM likes WHERE comment_id = $1 AND user_id = $2',
      [commentId, userId]
    );

    if (existing.rows.length > 0) {
      await pool.query('DELETE FROM likes WHERE comment_id = $1 AND user_id = $2', [commentId, userId]);
    } else {
      await pool.query('INSERT INTO likes (comment_id, user_id) VALUES ($1, $2)', [commentId, userId]);

      const commentInfo = await pool.query(`
        SELECT c.user_id, c.content, c.is_deleted, c.thread_id, t.title
        FROM comments c
        JOIN threads t ON c.thread_id = t.id
        WHERE c.id = $1
      `, [commentId]);

      if (commentInfo.rows.length > 0) {
        const target = commentInfo.rows[0];
        if (target.user_id !== userId && !target.is_deleted) {
          const msgSnippet = target.content ? `「${target.content.slice(0, 25)}」` : 'あなたの画像投稿';
          sendPushNotifications([target.user_id], {
            title: 'コメントにいいね💕がつきました',
            body: `${req.session.username}さんが${msgSnippet}にいいねしました`,
            tag: `like-${commentId}-${userId}`,
            threadId: target.thread_id
          });
        }
      }
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'いいねの処理に失敗しました' });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});