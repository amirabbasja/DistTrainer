export function escapeHTML(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function notificationMessages(item, chatId) {
  if (item.source !== 'status') return [{ chat_id: chatId, text: item.message }];
  // Telegram limits text after parsing entities. Keep escaped characters,
  // Unicode code points and italic tags intact across message boundaries.
  const messages = [];
  let text = '', length = 0, italic = false;
  const append = () => messages.push({ chat_id: chatId, text: text + (italic ? '</i>' : ''), parse_mode: 'HTML' });
  for (const token of item.message.match(/<i>|<\/i>|&(?:amp|lt|gt);|[\s\S]/gu) ?? []) {
    if (token === '<i>' || token === '</i>') {
      italic = token === '<i>';
    } else {
      const size = token.startsWith('&') && token.endsWith(';') ? 1 : token.length;
      if (length + size > 4096) {
        append();
        text = italic ? '<i>' : '';
        length = 0;
      }
      length += size;
    }
    text += token;
  }
  if (length) append();
  return messages;
}
