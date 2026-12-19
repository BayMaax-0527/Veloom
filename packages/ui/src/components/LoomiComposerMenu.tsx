import { FileText, Sparkles } from "lucide-react";
import styles from "./LoomiComposerMenu.module.css";

export interface LoomiComposerMenuItem {
  id: string;
  kind: "file" | "skill";
  label: string;
  subtitle?: string;
  insertText: string;
}

export interface LoomiComposerMenuProps {
  kind: "file" | "skill";
  items: LoomiComposerMenuItem[];
  activeIndex: number;
  onSelect: (item: LoomiComposerMenuItem) => void;
  onHover: (index: number) => void;
}

export function LoomiComposerMenu({ kind, items, activeIndex, onSelect, onHover }: LoomiComposerMenuProps) {
  if (items.length === 0) return null;
  return (
    <div
      className={styles.popover}
      role="listbox"
      aria-label={kind === "file" ? "引用工作区文件" : "选择技能指令"}
    >
      <div className={styles.header}>{kind === "file" ? "当前工作区文件" : "已启用技能"}</div>
      <div className={styles.list}>
        {items.map((item, idx) => {
          const active = idx === activeIndex;
          return (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={active}
              className={`${styles.item}${active ? ` ${styles.itemActive}` : ""}`}
              onMouseEnter={() => onHover(idx)}
              onMouseDown={(e) => {
                e.preventDefault();
                onSelect(item);
              }}
            >
              <span className={styles.itemIcon}>
                {item.kind === "file" ? <FileText size={14} /> : <Sparkles size={14} />}
              </span>
              <span className={styles.itemText}>
                <span className={styles.itemLabel}>{item.label}</span>
                {item.subtitle && <span className={styles.itemSub}>{item.subtitle}</span>}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
