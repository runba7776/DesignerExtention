import { useState } from 'react';
import type { ChatService, DeckVariant, SendRecord, SubscriptionService } from '../core/shared/contracts';
import { api } from './api';
import { chatServices } from './ChatHandoffPanel';
import { Icon } from './ui';

const letter = (index: number) => String.fromCharCode(65 + index);
/** Asks an AI for a design only, and shows what was sent. The wording, numbers and documents stay on this PC;
 * the AI gets the places of each slide, chart and table shapes and colour names. */
export function DesignOnlyPanel({
  variants,
  busy,
  connected,
  currentId,
  onDesign,
}: {
  variants: DeckVariant[];
  busy: boolean;
  connected: SubscriptionService[];
  currentId?: string;
  onDesign: (input: {
    variantId: string;
    service: ChatService;
    level: 'structure' | 'topic';
    topic?: string;
    direct?: boolean;
  }) => void;
}) {
  // A connected monthly AI receives the request directly: no copying, retries handled by the app.
  const direct = (id: ChatService) => connected.includes(id as SubscriptionService);
  const [designService, setDesignService] = useState<ChatService>('claude'),
    [level, setLevel] = useState<'structure' | 'topic'>('structure'),
    [topic, setTopic] = useState(''),
    [log, setLog] = useState<SendRecord[]>();
  const base = variants.find(v => v.id === currentId) ?? variants[0];
  function showLog() {
    if (log) {
      setLog(undefined);
      return;
    }
    api<{ records: SendRecord[] }>('/send-log')
      .then(r => setLog(r.records))
      .catch(() => setLog([]));
  }
  const name = (id: string) => {
    const index = variants.findIndex(v => v.id === id);
    return index < 0 ? '' : `${letter(index)}（${variants[index].label}）`;
  };
  return (
    <section className="design-request" aria-label="内容を送らずにデザインだけ頼む">
      {variants.length < 3 && base && (
        <div className="design-only">
          <h4>内容を送らずにデザインだけ頼む</h4>
          <p>
            選択中の案（{name(base.id)}
            ）の文章・数値・資料は送りません。送るのは、文字の枠の役割と文字数（〇・0・xで伏せた見本）、グラフと表の形、色の名前だけです。返ってきたデザインに、このPCで内容を入れて新しい案にします。ローカルLLMで作った資料にも使えます。
          </p>
          <div className="design-request-form">
            <label className="field compact">
              <span>デザインを頼むAI</span>
              <select
                value={designService}
                disabled={busy}
                onChange={event => setDesignService(event.target.value as ChatService)}
              >
                {(Object.keys(chatServices) as ChatService[]).map(id => (
                  <option key={id} value={id}>
                    {chatServices[id].name}
                    {direct(id) ? '（直接送る）' : '（コピーして渡す）'}
                  </option>
                ))}
              </select>
            </label>
            <label className="field compact">
              <span>送る範囲</span>
              <select
                value={level}
                disabled={busy}
                onChange={event => setLevel(event.target.value as 'structure' | 'topic')}
              >
                <option value="structure">骨組みのみ（推奨）</option>
                <option value="topic">骨組み＋話題名</option>
              </select>
            </label>
            {level === 'topic' && (
              <label className="field compact">
                <span>送ってよい話題名（40文字以内）</span>
                <input
                  value={topic}
                  maxLength={40}
                  disabled={busy}
                  placeholder="例：四半期の業績報告"
                  onChange={event => setTopic(event.target.value)}
                />
              </label>
            )}
            <button
              className="button secondary small"
              disabled={busy || (level === 'topic' && !topic.trim())}
              onClick={() =>
                onDesign({
                  variantId: base.id,
                  service: designService,
                  level,
                  ...(level === 'topic' ? { topic: topic.trim() } : {}),
                  ...(direct(designService) ? { direct: true } : {}),
                })
              }
            >
              <Icon name="shield" size={13} />
              デザインを頼む
            </button>
          </div>
          <small>
            送る前に、指示の全体を資料・本文・会話と照合し、同じ文字が1つでもあれば作成を止めます。照合結果と指示の記録（SHA-256）はこのPCに残ります。
            {level === 'topic' ? '話題名は、入力した文字がそのまま送られます。' : ''}
          </small>
        </div>
      )}
      <button className="text-link" onClick={showLog}>
        {log ? '送信記録を閉じる' : '送信記録を見る'}
      </button>
      {log &&
        (log.length ? (
          <ul className="send-log">
            {log.map(r => (
              <li key={r.sha256 + r.at}>
                <span>{new Date(r.at).toLocaleString('ja-JP')}</span>
                <span>
                  {chatServices[r.service as ChatService]?.name ?? r.service}・
                  {r.level === 'masked'
                    ? `伏せ字（${r.masked ?? 0}件）・${r.task}`
                    : r.level === 'topic'
                      ? `話題名「${r.topic ?? ''}」`
                      : '骨組みのみ'}
                  {r.slides ? `・${r.slides}枚` : ''}・{r.characters.toLocaleString()}文字
                </span>
                <span>
                  一致 {r.hits}件（照合 {r.checkedCharacters.toLocaleString()}文字）・
                  <code>{r.sha256.slice(0, 12)}…</code>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="send-log-empty">まだ送信記録はありません。</p>
        ))}
    </section>
  );
}
