import { useState, type RefObject } from 'react';
import type { DocumentInfo, Session, Settings } from '../../core/shared/contracts';
import { MAX_PROMPT_CHARACTERS, MAX_SLIDES } from '../../core/shared/contracts';
import { Icon, Spinner } from '../ui';

function placeholderFor(session: Session | undefined, revising: boolean, sample: boolean) {
  if (revising) return '変えたいところを教えてください。\n例：説明を短くして、比較グラフを大きく';
  if (session?.recovery?.task === 'plan') return '優先する条件や、構成を短くする希望を入力できます。';
  if (session?.phase === 'clarifying')
    return '質問への回答を入力してください。\nまだ決まっていないことは「おまかせ」で大丈夫です。';
  if (session?.phase === 'outline') return '変えたい構成があれば、ここに入力してください。';
  if (session?.phase === 'ready') return '資料全体の構成を見直す指示、または各スライドの鉛筆ボタンから修正できます。';
  if (sample) return 'サンプル体験では、実際にAIで作った記録を再生して\n3案の比較・作成・見直しの流れを試せます。';
  return '伝えたいことを、自由に。\n例：数学の面白さを、身近な例から紹介したい\n例：添付資料を比べて、違いが伝わるようにまとめて';
}

/** The materials, the prompt and the send button. Before a deck is started, files can be added or dropped here. */
export function PromptEditor({
  session,
  documents,
  prompt,
  selectedSlideIndex,
  settings,
  themeName,
  sample,
  busy,
  loading,
  waiting,
  promptInput,
  fileInput,
  onPrompt,
  onSubmit,
  onAddFiles,
  onRemoveDocument,
  onClearSlide,
  onSettings,
}: {
  session?: Session;
  documents: DocumentInfo[];
  prompt: string;
  /** The slide being revised, counted from 0. */
  selectedSlideIndex?: number;
  settings: Settings;
  themeName?: string;
  /** The sample drive: no files are read. */
  sample: boolean;
  busy: boolean;
  loading: boolean;
  /** A chat hand-off is waiting for the AI's reply. */
  waiting: boolean;
  promptInput: RefObject<HTMLTextAreaElement>;
  fileInput: RefObject<HTMLInputElement>;
  onPrompt: (value: string) => void;
  onSubmit: () => void;
  onAddFiles: (files: FileList | null) => void;
  onRemoveDocument: (id: string) => void;
  onClearSlide: () => void;
  onSettings: () => void;
}) {
  const [dropActive, setDropActive] = useState(false);
  const revising = selectedSlideIndex !== undefined;
  return (
    <div
      className={`editor ${dropActive ? 'drop-active' : ''}`}
      onDragOver={event => {
        event.preventDefault();
        if (!session && !busy) setDropActive(true);
      }}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropActive(false);
      }}
      onDrop={event => {
        event.preventDefault();
        setDropActive(false);
        onAddFiles(event.dataTransfer.files);
      }}
    >
      <div className="materials">
        <div className="section-label">
          <Icon name="file" size={14} />
          資料<span className="optional">任意</span>
        </div>
        {documents.length > 0 && (
          <div className="files">
            {documents.map(doc => (
              <div className="file-chip" key={doc.id} title={`${doc.name} · ${doc.characters.toLocaleString()}文字`}>
                <Icon name="file" size={13} />
                <span>{doc.name}</span>
                {!session && (
                  <button
                    className="icon-button"
                    disabled={busy}
                    aria-label={`${doc.name}を外す`}
                    onClick={() => onRemoveDocument(doc.id)}
                  >
                    <Icon name="close" size={13} />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {!session && (
          <div className="upload-area">
            <button
              type="button"
              className="attachment-button"
              onClick={() => fileInput.current?.click()}
              disabled={busy || loading || sample}
            >
              <Icon name="plus" size={16} />
              資料を追加
            </button>
            <span className="upload-hint">PDF / CSV / XLSX / PPTX / TXT / MD{!sample && ' · ドロップもできます'}</span>
            <input
              ref={fileInput}
              type="file"
              className="sr-only"
              tabIndex={-1}
              multiple
              accept=".pdf,.csv,.xlsx,.pptx,.txt,.md"
              onChange={event => onAddFiles(event.target.files)}
            />
          </div>
        )}
        {session && documents.length === 0 && (
          <span className="upload-hint">{sample ? 'サンプル内のデータを使用' : '添付資料なし'}</span>
        )}
      </div>
      <div className="prompt-area">
        <label className="section-label" htmlFor="prompt">
          {revising ? `スライド ${String(selectedSlideIndex + 1).padStart(2, '0')} の修正` : 'プロンプト'}
          {revising && (
            <button className="text-link" style={{ marginLeft: 'auto', fontSize: 10 }} onClick={onClearSlide}>
              取り消す
            </button>
          )}
        </label>
        <textarea
          id="prompt"
          ref={promptInput}
          value={prompt}
          onChange={event => onPrompt(event.target.value)}
          disabled={busy || loading || waiting || (!session && sample)}
          onKeyDown={event => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
              event.preventDefault();
              onSubmit();
            }
          }}
          placeholder={placeholderFor(session, revising, sample)}
        />
      </div>
      <p className={`prompt-count ${prompt.length > MAX_PROMPT_CHARACTERS ? 'over' : ''}`}>
        {prompt.length.toLocaleString()} / {MAX_PROMPT_CHARACTERS.toLocaleString()}文字 ·
        長文は構成確認で条件を整理します
      </p>
      <div className="editor-footer">
        <div className="editor-meta">
          <button className="mode-button" onClick={onSettings}>
            {settings.mode === 'reading' ? '読む資料' : '発表用'}
          </button>
          <span className="meta-divider" />
          <button className="mode-button" onClick={onSettings}>
            {typeof settings.slideCount === 'number'
              ? `表紙込み ${settings.slideCount} 枚`
              : `枚数おまかせ（最大${MAX_SLIDES}枚）`}
          </button>
          <button className="mode-button" onClick={onSettings}>
            {themeName ?? 'テーマおまかせ'}
          </button>
        </div>
        <button
          type="button"
          className="button primary"
          onClick={onSubmit}
          disabled={busy || loading || waiting || (!prompt.trim() && (!sample || !!session))}
        >
          {busy ? <Spinner /> : <Icon name={revising ? 'edit' : 'arrow'} size={16} />}
          <span>
            {waiting
              ? 'AIの返答を待っています'
              : revising
                ? '修正する'
                : !session
                  ? sample
                    ? 'サンプルを見る'
                    : '構成を考える'
                  : '送信'}
          </span>
        </button>
      </div>
    </div>
  );
}
