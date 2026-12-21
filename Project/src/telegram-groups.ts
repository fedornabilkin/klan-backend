import { z } from 'zod';
import type { AuthDependencies } from './auth.js';
import { HttpError } from './errors.js';

export const chatId = z.string().regex(/^-[1-9]\d{0,15}$/).refine(id => Number.isSafeInteger(Number(id)));

export function groupAddress(address: string): string {
  if (chatId.safeParse(address).success) return address;
  const message = /^(?:https?:\/\/)?t\.me\/c\/([1-9]\d{0,11})(?:\/[1-9]\d{0,9}){1,2}\/?(?:[?#]\S*)?$/i.exec(address);
  if (message && Number(message[1]) <= 997_852_516_352) {
    // Telegram uses an MTProto channel ID in links, even when a topic follows it.
    // https://core.telegram.org/api/bots/ids#supergroup-channel-ids
    return String(-1_000_000_000_000 - Number(message[1]));
  }
  const handle = /^@([a-z][a-z0-9_]{3,31})$/i.exec(address)?.[1]
    ?? /^(?:https?:\/\/)?t\.me\/([a-z][a-z0-9_]{3,31})(?:\/[1-9]\d*){0,2}\/?(?:[?#]\S*)?$/i.exec(address)?.[1];
  if (handle && handle.toLowerCase() !== 'joinchat') return '@' + handle;
  throw new HttpError(400, 'INVALID_CHAT', 'Вставьте ссылку на сообщение в группе, @имя или отрицательный ID. Ссылка-приглашение не подходит.');
}

export async function verifyGroup(bot: AuthDependencies, address: string) {
  const botId = bot.botId?.();
  if (!botId || !bot.telegramRequest) {
    throw new HttpError(503, 'BOT_UNAVAILABLE', 'Бот Клана сейчас недоступен. Попробуйте ещё раз позже.');
  }
  const chat = await bot.telegramRequest<{id:number; type:string; title:string}>('getChat', {chat_id:address}).catch(() => undefined);
  if (!chat || !['group','supergroup','channel'].includes(chat.type) || !chatId.safeParse(String(chat.id)).success
    || (address.startsWith('-') && String(chat.id) !== address) || !chat.title?.trim()) {
    throw new HttpError(422, 'CHAT_UNAVAILABLE', 'Бот не смог открыть сообщество. Проверьте адрес и добавьте бота Клана в администраторы.');
  }
  const id = String(chat.id);
  const member = await bot.telegramRequest<{status:string}>('getChatMember', {chat_id:id, user_id:botId}).catch(() => undefined);
  if (!member?.status || bot.botId?.() !== botId) {
    throw new HttpError(503, 'BOT_CHECK_FAILED', 'Не удалось проверить права бота Клана. Проверьте доступ бота и повторите попытку.');
  }
  if (member.status !== 'administrator' && member.status !== 'creator') {
    throw new HttpError(422, 'BOT_NOT_ADMIN', 'Назначьте бота Клана администратором сообщества «' + chat.title + '» и повторите попытку.');
  }
  return { id, title:chat.title.trim().slice(0,128) };
}
