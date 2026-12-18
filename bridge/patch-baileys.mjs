import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BAILEYS_LIB = path.join(__dirname, 'node_modules', '@whiskeysockets', 'baileys', 'lib');

function applyReplacements(relPath, rules) {
  const fullPath = path.join(BAILEYS_LIB, relPath);
  if (!fs.existsSync(fullPath)) {
    console.warn(`[patch-baileys] Skipping missing file: ${relPath}`);
    return false;
  }
  let content = fs.readFileSync(fullPath, 'utf8');
  let changed = false;

  for (const rule of rules) {
    if (content.includes(rule.after)) {
      continue; // already patched
    }
    if (!content.includes(rule.before)) {
      console.warn(`[patch-baileys] Pattern "${rule.name}" not found in ${relPath} (Baileys version may have changed).`);
      continue;
    }
    content = content.replace(rule.before, rule.after);
    changed = true;
    console.log(`[patch-baileys] Applied "${rule.name}" to ${relPath}`);
  }

  if (changed) {
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  return changed;
}

export function applyBaileysPatches() {
  if (!fs.existsSync(BAILEYS_LIB)) return;

  // 1. decode-wa-message.js:
  //    In Baileys 7.2.4, outgoing companion messages sent to Meta AI (@bot) had
  //    `recipient && !isJidMetaAI(recipient)` which dropped the @bot recipient and
  //    routed the message into the user's own self-chat. That also stored its
  //    messageSecret under the user's LID/PN instead of @bot, causing Meta AI's
  //    encrypted msmsg replies to fail decryption (NACK 495 parent-missing).
  applyReplacements(path.join('Utils', 'decode-wa-message.js'), [
    {
      name: 'route-self-sent-meta-ai-to-recipient',
      before: 'if (recipient && !isJidMetaAI(recipient)) {',
      after: 'if (recipient && (!isJidMetaAI(recipient) || isMe(from) || isMeLid(from))) {',
    },
    {
      name: 'no-sender-alt-on-meta-ai-chat',
      before: 'remoteJidAlt: !isJidGroup(chatId) && !isJidBroadcast(chatId) ? addressingContext.senderAlt : undefined,',
      after: 'remoteJidAlt: !isJidGroup(chatId) && !isJidBroadcast(chatId) && !isJidMetaAI(chatId) ? addressingContext.senderAlt : undefined,',
    },
    {
      name: 'preserve-dsm-meta-ai-destination',
      before: 'let msg = proto.Message.decode(e2eType !== \'plaintext\' ? unpadRandomMax16(msgBuffer) : msgBuffer);\n                        msg = unwrapDeviceSentMessage(msg);',
      after: [
        'let msg = proto.Message.decode(e2eType !== \'plaintext\' ? unpadRandomMax16(msgBuffer) : msgBuffer);',
        '                        const dsmDest = msg.deviceSentMessage?.destinationJid;',
        '                        if (dsmDest && isJidMetaAI(dsmDest) && fullMessage.key.fromMe) {',
        '                            fullMessage.key.remoteJid = dsmDest;',
        '                            fullMessage.key.remoteJidAlt = undefined;',
        '                        }',
        '                        msg = unwrapDeviceSentMessage(msg);',
      ].join('\n'),
    },
  ]);

  // 2. messages-recv.js:
  //    - Warn (instead of debug) when an msmsg Meta AI reply cannot be decrypted.
  //    - Preserve bot edit_target_id / edit type on decrypted Meta AI messages so
  //      streamed updates replace the same bubble cleanly, and route group @Meta AI
  //      replies to the target group chat.
  //    - Check ignoreJid against @bot recipient consistently.
  applyReplacements(path.join('Socket', 'messages-recv.js'), [
    {
      name: 'warn-on-msmsg-decrypt-failure',
      before: "logger.debug({ msgId: node.attrs.id, from: node.attrs.from, reason, ...extra }, 'could not decrypt msmsg');",
      after: "logger.warn({ msgId: node.attrs.id, from: node.attrs.from, reason, ...extra }, 'could not decrypt msmsg');",
    },
    {
      name: 'attach-bot-edit-metadata-and-group-target',
      before: "msg.message = result.message;\n                acked = true;",
      after: [
        'msg.message = result.message;',
        '                if (botNode?.attrs.edit_target_id) {',
        '                    msg.botEditTargetId = botNode.attrs.edit_target_id;',
        '                }',
        '                if (botNode?.attrs.edit) {',
        '                    msg.botEditType = botNode.attrs.edit;',
        '                }',
        '                if (metaNode?.attrs.target_chat_jid && isJidGroup(metaNode.attrs.target_chat_jid)) {',
        '                    msg.key.remoteJid = metaNode.attrs.target_chat_jid;',
        '                    msg.key.participant = msg.key.participant || author;',
        '                }',
        '                acked = true;',
      ].join('\n'),
    },
    {
      name: 'process-node-meta-ai-recipient',
      before: 'else if (attrs.recipient && !isJidMetaAI(attrs.recipient)) {',
      after: 'else if (attrs.recipient) {',
    },
    {
      name: 'sender-receipt-author-for-meta-ai',
      before: [
        '                            if (isPnUser(remoteJid) ||',
        '                                isLidUser(remoteJid) ||',
        '                                isHostedPnUser(remoteJid) ||',
        '                                isHostedLidUser(remoteJid)) {',
        '                                participant = author;',
        '                            }',
      ].join('\n'),
      after: [
        '                            if (isPnUser(remoteJid) ||',
        '                                isLidUser(remoteJid) ||',
        '                                isHostedPnUser(remoteJid) ||',
        '                                isHostedLidUser(remoteJid) ||',
        '                                isJidMetaAI(remoteJid)) {',
        '                                participant = author;',
        '                            }',
      ].join('\n'),
    },
  ]);

  // 3. messages-send.js:
  //    - Mirror whatsmeow/user.go: @bot JIDs return empty results from USync
  //      device queries, so return the bare @bot JID directly as a device.
  //    - Include @bot JIDs in assertSessions wireJids so prekey bundles are
  //      fetched for Meta AI instead of silently dropped.
  //    - Address @bot sends using our LID identity (matching WAWebBotMessageSecret
  //      and message-addon.js preferLid for @bot replies).
  applyReplacements(path.join('Socket', 'messages-send.js'), [
    {
      name: 'usync-keep-bot-jid-as-device',
      before: [
        '            if (isExplicitDevice && user) {',
        '                deviceResults.push({',
        '                    user,',
        '                    device,',
        '                    jid',
        '                });',
        '                return null;',
        '            }',
      ].join('\n'),
      after: [
        '            if (isExplicitDevice && user) {',
        '                deviceResults.push({',
        '                    user,',
        '                    device,',
        '                    jid',
        '                });',
        '                return null;',
        '            }',
        "            if (jid.endsWith('@bot') && user) {",
        '                deviceResults.push({',
        '                    user,',
        '                    device: undefined,',
        '                    jid: jidNormalizedUser(jid)',
        '                });',
        '                return null;',
        '            }',
      ].join('\n'),
    },
    {
      name: 'assert-sessions-include-bot-jids',
      before: '...jidsRequiringFetch.filter(jid => !!isLidUser(jid) || !!isHostedLidUser(jid)),',
      after: "...jidsRequiringFetch.filter(jid => !!isLidUser(jid) || !!isHostedLidUser(jid) || jid.endsWith('@bot')),",
    },
    {
      name: 'use-lid-own-id-for-bot-chats',
      before: "if (isLid && meLid) {\n                    ownId = meLid;",
      after: "if ((isLid || server === 'bot') && meLid) {\n                    ownId = meLid;",
    },
    {
      name: 'use-lid-sender-identity-for-bot-chats',
      before: 'const senderIdentity = isLid && meLid',
      after: "const senderIdentity = (isLid || server === 'bot') && meLid",
    },
    {
      name: 'sender-receipt-recipient-for-bot-chats',
      before: 'if (type === \'sender\' && (isPnUser(jid) || isLidUser(jid) || isHostedPnUser(jid) || isHostedLidUser(jid))) {',
      after: "if (type === 'sender' && (isPnUser(jid) || isLidUser(jid) || isHostedPnUser(jid) || isHostedLidUser(jid) || (typeof jid === 'string' && jid.endsWith('@bot') && participant))) {",
    },
  ]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  applyBaileysPatches();
}
