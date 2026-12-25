import { useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { Avatar } from "../Avatar/Avatar";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import { useAvatarUrlForEmail } from "../../contexts/IdentityAvatarsContext";
import styles from "./CoAuthorInput.module.css";
import { TextBox } from "../TextBox/TextBox";

export interface CoAuthor {
  name: string;
  email: string;
}

interface Props {
  value: CoAuthor[];
  onChange: (next: CoAuthor[]) => void;
  /** People to offer in the autocomplete dropdown — built by the parent
   *  from signed-in identities + recent commit authors. */
  suggestions: CoAuthor[];
  disabled?: boolean;
}

/** Parse a free-typed `Name <email>` string. Returns null if it doesn't
 *  match — mirrors the regex shape used by CommitArea's parseCoAuthors. */
function parseFreeText(raw: string): CoAuthor | null {
  const m = raw.trim().match(/^([^<]+)<([^>]+)>$/);
  if (!m) return null;
  const name = m[1]!.trim();
  const email = m[2]!.trim();
  if (!name || !email) return null;
  return { name, email };
}

/**
 * GitHub-Desktop-style co-author input: existing co-authors render as
 * avatar pills with a remove button, and a text field offers an
 * autocomplete dropdown of suggested people (keyed on name/email since we
 * have no GitHub mentionables API). Free-text `Name <email>` entry still
 * works for anyone not in the suggestion list.
 */
export function CoAuthorInput({ value, onChange, suggestions, disabled }: Props) {
  const [query, setQuery] = useState("");
  const [focused, setFocused] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const getAvatarUrl = useAvatarUrlForEmail();

  const addedEmails = useMemo(
    () => new Set(value.map((c) => c.email.toLowerCase())),
    [value]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return suggestions
      .filter((s) => !addedEmails.has(s.email.toLowerCase()))
      .filter(
        (s) =>
          !q ||
          s.name.toLowerCase().includes(q) ||
          s.email.toLowerCase().includes(q)
      )
      .slice(0, 8);
  }, [suggestions, addedEmails, query]);

  const addCoAuthor = (c: CoAuthor) => {
    if (addedEmails.has(c.email.toLowerCase())) return;
    onChange([...value, c]);
    setQuery("");
    setHighlight(0);
    inputRef.current?.focus();
  };

  const removeAt = (i: number) => {
    onChange(value.filter((_, idx) => idx !== i));
    inputRef.current?.focus();
  };

  const dropdownOpen = focused && filtered.length > 0;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // No composition guard here: TextBox drops every keystroke that belongs
    // to an open IME candidate window before this runs.
    if (e.key === "ArrowDown" && dropdownOpen) {
      e.preventDefault();
      setHighlight((h) => Math.min(h + 1, filtered.length - 1));
    } else if (e.key === "ArrowUp" && dropdownOpen) {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const picked = dropdownOpen ? filtered[highlight] : undefined;
      if (picked) {
        addCoAuthor(picked);
        return;
      }
      const free = parseFreeText(query);
      if (free) addCoAuthor(free);
    } else if (e.key === "Escape") {
      if (dropdownOpen) {
        e.preventDefault();
        e.stopPropagation();
        setQuery("");
      }
    } else if (e.key === "Backspace" && query === "" && value.length > 0) {
      e.preventDefault();
      removeAt(value.length - 1);
    }
  };

  return (
    <div className={styles.root}>
      <div
        className={styles.box}
        onClick={() => inputRef.current?.focus()}
        data-disabled={disabled ? "true" : undefined}
      >
        {value.map((c, i) => (
          <span
            key={`${c.email.toLowerCase()}-${i}`}
            className={styles.pill}
            title={`${c.name} <${c.email}>`}
          >
            <Avatar
              name={c.name}
              email={c.email}
              url={getAvatarUrl(c.email)}
              size={16}
            />
            <span className={styles.pillName}>{c.name}</span>
            <button
              type="button"
              className={styles.pillRemove}
              onClick={(e) => {
                e.stopPropagation();
                removeAt(i);
              }}
              disabled={disabled}
              aria-label={`Remove co-author ${c.name}`}
              title="Remove"
            >
              <X size={11} strokeWidth={2} aria-hidden="true" />
            </button>
          </span>
        ))}
        <TextBox
          ref={inputRef}
          className={styles.input}
          value={query}
          onValueChange={(v) => {
            setQuery(v);
            setHighlight(0);
          }}
          onFocus={() => setFocused(true)}
          // Delay so a click on a dropdown row registers before close.
          onBlur={() => setTimeout(() => setFocused(false), 120)}
          onKeyDown={handleKeyDown}
          placeholder={value.length === 0 ? "Name <email>" : ""}
          disabled={disabled}
          spellCheck={false}
          aria-label="Add co-author"
        />
      </div>
      {dropdownOpen && (
        <ul className={styles.dropdown} role="listbox">
          {filtered.map((s, i) => (
            <li
              key={s.email.toLowerCase()}
              role="option"
              aria-selected={i === highlight}
              className={`${styles.option} ${
                i === highlight ? styles.optionActive : ""
              }`}
              onMouseDown={(e) => {
                // mousedown (not click) so it fires before the input blur.
                e.preventDefault();
                addCoAuthor(s);
              }}
              onMouseEnter={() => setHighlight(i)}
            >
              <Avatar
                name={s.name}
                email={s.email}
                url={getAvatarUrl(s.email)}
                size={20}
              />
              <span className={styles.optionText}>
                <span className={styles.optionName}>{s.name}</span>
                <PrivateEmail className={styles.optionEmail}>
                  {s.email}
                </PrivateEmail>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
