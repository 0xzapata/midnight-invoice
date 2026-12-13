import * as React from "react";
import { Check, ChevronsUpDown } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { currencies } from "@/lib/currencies";

interface CurrencySelectorProps {
  value: string;
  onChange: (value: string) => void;
  className?: string;
  align?: "start" | "center" | "end";
  /** Id of the trigger button, so a `<label htmlFor>` names it. */
  id?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}

/**
 * Currency combobox. Give it a name: `id` + a `<label htmlFor>`, `aria-labelledby`
 * or `aria-label` (without one it falls back to "Currency").
 */
export function CurrencySelector({
  value,
  onChange,
  className,
  align = "start",
  id,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
}: CurrencySelectorProps) {
  const [open, setOpen] = React.useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          id={id}
          role="combobox"
          aria-expanded={open}
          aria-label={ariaLabel ?? (id || ariaLabelledBy ? undefined : "Currency")}
          aria-labelledby={ariaLabelledBy}
          className={cn("w-full justify-between bg-secondary border-border", className)}
        >
          <span className="truncate">
            {value
              ? currencies.find((currency) => currency.value === value)?.label
              : "Select currency..."}
          </span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[300px] p-0" align={align} aria-label="Choose currency">
        <Command>
          <CommandInput placeholder="Search currency..." />
          <CommandList>
            <CommandEmpty>No currency found.</CommandEmpty>
            <CommandGroup>
              {currencies.map((currency) => (
                <CommandItem
                  key={currency.value}
                  value={currency.label}
                  onSelect={() => {
                    onChange(currency.value === value ? "" : currency.value);
                    setOpen(false);
                  }}
                >
                  <Check
                    className={cn(
                      "mr-2 h-4 w-4",
                      value === currency.value ? "opacity-100" : "opacity-0"
                    )}
                  />
                  {currency.label}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
