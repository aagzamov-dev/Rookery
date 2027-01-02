export function PasswordHint({ length }: { length: number }) {
  return (
    <p
      role="status"
      className={length > 0 && length < 16 ? "password-warning" : ""}
    >
      {length > 0 && length < 16
        ? "Short passwords are easier to guess. Use 16 or more characters if you can."
        : "8 characters minimum. We recommend 16 or more."}
    </p>
  );
}
