import type { InputHTMLAttributes, Ref } from "react";
import styles from "./TextInput.module.css";

export function TextInput({
  className,
  ref,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) {
  return <input {...props} ref={ref} className={`${styles.input} ${className ?? ""}`} />;
}
