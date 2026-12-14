import { useState } from 'react';
import { IconCheck } from '../../icons/DojoIcons';

export interface BoolToggleProps {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

export function BoolToggle({
  checked,
  disabled = false,
  onChange,
}: BoolToggleProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      disabled={disabled}
      className={`dojo-checkbox-box ${checked ? 'checked' : ''}`}
      onClick={() => onChange(!checked)}
    >
      {checked && <IconCheck size={10} />}
    </button>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  options: Array<SegmentedOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  title?: string;
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
  title,
}: SegmentedControlProps<T>) {
  return (
    <div className={`dojo-segmented${disabled ? ' disabled' : ''}`} title={title}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          disabled={disabled}
          className={`dojo-segmented-opt ${opt.value === value ? 'active' : ''}`}
          onClick={() => {
            if (!disabled) onChange(opt.value);
          }}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export interface SelectOption<T extends string> {
  value: T;
  label: string;
}

export interface SelectFieldProps<T extends string> {
  value: T;
  options: Array<SelectOption<T>>;
  onChange: (value: T) => void;
}

export function SelectField<T extends string>({
  value,
  options,
  onChange,
}: SelectFieldProps<T>) {
  return (
    <select
      className="dojo-field-select"
      value={value}
      onChange={(e) => onChange(e.target.value as T)}
    >
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  );
}

export interface TextFieldProps {
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  onCommit?: (value: string) => void;
}

export function TextField({
  value,
  placeholder,
  onChange,
  onCommit,
}: TextFieldProps) {
  return (
    <input
      type="text"
      className="dojo-field-input"
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      onBlur={(e) => onCommit?.(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}

export interface TelemetryValueProps {
  value: string | number;
  tone?: 'default' | 'blue' | 'orange' | 'green' | 'yellow' | 'muted';
  dot?: 'green' | 'yellow' | 'red' | 'blue' | 'orange';
}

export function TelemetryValue({
  value,
  tone = 'default',
  dot,
}: TelemetryValueProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(String(value));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 900);
  };

  return (
    <span
      className={`dojo-telemetry-val ${tone !== 'default' ? tone : ''}`}
      onClick={handleCopy}
      title="Click to copy"
    >
      {dot && <span className={`dojo-status-dot ${dot}`} />}
      <span>{copied ? 'Copied' : value}</span>
    </span>
  );
}

export interface JsonPayloadFieldProps {
  value: string;
  error?: string | null;
  onChange: (text: string) => void;
}

export function JsonPayloadField({
  value,
  error,
  onChange,
}: JsonPayloadFieldProps) {
  return (
    <div style={{ width: '100%' }}>
      <textarea
        className="dojo-field-textarea"
        rows={4}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {error && <div className="dojo-field-error">{error}</div>}
    </div>
  );
}
