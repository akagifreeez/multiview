// electron/irc.cjs — Twitch コメント(IRC・匿名読み取り専用)の接続管理
// チャンネルごとに 1 接続を張り、PRIVMSG を callback へ流す。
// 匿名接続(justinfan)は読み取り専用で投稿はできない。PING/PONG を自動応答する。
"use strict";

const tls = require("node:tls");

class TwitchChatHub {
  constructor() {
    this.socks = new Map(); // channel(lower) → socket
    this.handlers = new Map(); // channel(lower) → fn(comment)
  }

  // コメント受信を購読する。既に接続があれば使い回す
  subscribe(channel, onComment) {
    const ch = String(channel ?? "").toLowerCase();
    if (!/^[a-z0-9_]{3,25}$/.test(ch)) return false;
    this.handlers.set(ch, onComment);
    if (!this.socks.has(ch)) this.connect(ch);
    return true;
  }

  unsubscribe(channel) {
    const ch = String(channel ?? "").toLowerCase();
    this.handlers.delete(ch);
    const sock = this.socks.get(ch);
    if (sock && !this.handlers.has(ch)) {
      try { sock.write(`PART #${ch}\r\n`); sock.destroy(); } catch { }
      this.socks.delete(ch);
    }
  }

  connect(ch) {
    const sock = tls.connect(
      { host: "irc.chat.twitch.tv", port: 6697, checkServerIdentity: () => { } },
      () => {
        sock.write("PASS SCHMOOPIIE\r\n");
        sock.write("NICK justinfan31337\r\n");
        sock.write(`JOIN #${ch}\r\n`);
      },
    );
    sock.setKeepAlive(true);
    sock.on("error", () => {
      // 切れたら 10 秒後に再接続(購読が残っていれば)
      this.socks.delete(ch);
      if (this.handlers.has(ch)) {
        setTimeout(() => { if (this.handlers.has(ch) && !this.socks.has(ch)) this.connect(ch); }, 10_000);
      }
    });
    sock.on("close", () => {
      this.socks.delete(ch);
      if (this.handlers.has(ch)) {
        setTimeout(() => { if (this.handlers.has(ch) && !this.socks.has(ch)) this.connect(ch); }, 10_000);
      }
    });
      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\r\n");
        buf = lines.pop();
        for (const line of lines) {
          if (line.startsWith("PING")) { sock.write("PONG :tmi.twitch.tv\r\n"); continue; }
          if (!line.includes("PRIVMSG")) continue;
          // 例: @badge-info=…;display-name=名前;… :user!user@user.tmi.twitch.tv PRIVMSG #channel :本文
          const name = line.match(/display-name=([^;]*)/)?.[1]
            ?? line.match(/:([^!]+)!/)?.[1]
            ?? "?";
          const msg = line.match(/PRIVMSG #[^\s]+ :(.*)$/)?.[1];
          if (!msg) continue;
          // アクション(/me)の制御コードを落とす
          const text = msg.replace(/^\u0001ACTION (.*)\u0001$/, "$1");
          // ハンドラ内の例外でメインプロセスごと落ちないように隔離する
          try {
            this.handlers.get(ch)?.({ user: name, text });
          } catch (e) {
            console.error("multiview: irc handler failed:", e?.message ?? e);
          }
        }
      });
    this.socks.set(ch, sock);
  }
}

module.exports = { TwitchChatHub };
