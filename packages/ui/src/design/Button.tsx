import type { ComponentProps } from "react";

type ButtonProps = ComponentProps<"button"> & {
  variant?: "primary" | "secondary" | "ghost" | "text";
  shape?: "pill";
  size?: "compact";
};

export function Button({ variant = "secondary", shape, size, className, ...props }: ButtonProps) {
  const classes = ["button", `button--${variant}`, shape && "button--pill", size && "button--compact", className].filter(Boolean);
  return <button type="button" className={classes.join(" ")} {...props} />;
}

export function IconButton({ className, variant = "ghost", ...props }: ButtonProps & { "aria-label": string }) {
  return <Button variant={variant} className={className ? `icon-button ${className}` : "icon-button"} {...props} />;
}
