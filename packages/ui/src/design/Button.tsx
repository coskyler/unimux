import type { ComponentProps } from "react";

type ButtonProps = ComponentProps<"button">;

export function Button({ variant = "secondary", ...props }: Omit<ButtonProps, "className"> & {
  variant?: "secondary" | "primary";
}) {
  return <button type="button" className={`button button--${variant}`} {...props} />;
}

export function IconButton({ className, ...props }: ButtonProps & { "aria-label": string }) {
  return <button type="button" className={className ? `icon-button ${className}` : "icon-button"} {...props} />;
}
