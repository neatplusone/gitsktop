import { useEffect, useState } from "react";
import styles from "./Avatar.module.css";

interface Props {
  name: string;
  email?: string;
  size?: number;
  url?: string | null;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return ((parts[0]![0] ?? "") + (parts[1]![0] ?? "")).toUpperCase();
}

function colorFor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash << 5) - hash + seed.charCodeAt(i);
    hash |= 0;
  }
  const hue = Math.abs(hash) % 360;
  return `hsl(${hue}, 48%, 42%)`;
}

export function Avatar({ name, email, size = 18, url }: Props) {
  const seed = (email || name || "?").toLowerCase();
  const text = initials(name || email || "?");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [url]);

  const showImg = !!url && !failed;

  return (
    <span
      className={styles.avatar}
      style={{
        width: size,
        height: size,
        background: colorFor(seed),
        fontSize: Math.max(8, Math.round(size * 0.42)),
      }}
      title={email ? `${name} <${email}>` : name}
    >
      {showImg ? (
        <img
          src={url ?? ""}
          alt=""
          width={size}
          height={size}
          onError={() => setFailed(true)}
          style={{
            width: "100%",
            height: "100%",
            borderRadius: "50%",
            objectFit: "cover",
            display: "block",
          }}
        />
      ) : (
        text
      )}
    </span>
  );
}
