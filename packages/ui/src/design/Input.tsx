import type { ComponentProps } from "react";

export function Input({ variant = "default", className, ...props }: ComponentProps<"input"> & {
  variant?: "default" | "inline";
}) {
  return <input className={`input input--${variant}${className ? ` ${className}` : ""}`} {...props} />;
}
