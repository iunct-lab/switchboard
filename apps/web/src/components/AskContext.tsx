import { questionHead } from "../asks.ts";
import { t } from "../i18n.ts";
import { panels as m } from "../i18n/panels.ts";

/**
 * What a question is about, above it: its first lines, 全文 opens the rest in place (the same cut as a long question).
 * The words are an Issue's or a Task's, drawn as text. Nothing is drawn where the record has none.
 */
export function AskBackground(props: { text: string | null | undefined }) {
  const { text } = props;
  if (!text) return null;
  const q = questionHead(text);
  return (
    <div className="ask-context">
      <div className="ask-context-label">{t(m.background)}</div>
      {!q.more ? (
        <div className="ask-context-text">{text}</div>
      ) : (
        <details className="ask-context-text">
          <summary>
            <span className="q-head">{q.head}</span>
            <span className="hint q-more"> {t(m.questionWhole)}</span>
            <span className="hint q-less">{t(m.questionFold)}</span>
          </summary>
          {text}
        </details>
      )}
    </div>
  );
}

/** Why the recommended button is recommended, under the buttons; nothing where there is no reason. */
export function AskWhy(props: { why: string | null | undefined }) {
  if (!props.why) return null;
  return (
    <div className="ask-context ask-why">
      <div className="ask-context-label">{t(m.recommendationWhy)}</div>
      <div className="ask-context-text">{props.why}</div>
    </div>
  );
}
