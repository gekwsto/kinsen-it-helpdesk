"use client";

import * as React from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown, ChevronUp, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { matchesSearch, orderSelectedFirst } from "@/lib/selection-order";

/**
 * Canonical single-select (Radix Select) — extended once, here, so EVERY
 * dropdown in the app gets the same selection UX:
 *  - a search input at the top of the open list (case-insensitive, over the
 *    option's visible text or its `textValue`);
 *  - the selected option first, then the rest in their original order — for
 *    every list, including ordinal ones (status / priority / importance /
 *    quarter): presentation only, the business order of the remaining
 *    options, the values and any ranking are untouched;
 *  - the selected option stays listed even when it doesn't match the search.
 * The Radix API, values, roles (combobox / listbox / option) and keyboard
 * behaviour are unchanged; nothing is reordered while the list is closed.
 */
interface SelectUxState {
  value: string | undefined;
  open: boolean;
}
const SelectUxContext = React.createContext<SelectUxState>({ value: undefined, open: false });

function Select({ value, defaultValue, onValueChange, open, defaultOpen, onOpenChange, ...props }: React.ComponentPropsWithoutRef<typeof SelectPrimitive.Root>) {
  const [innerValue, setInnerValue] = React.useState(defaultValue);
  const [innerOpen, setInnerOpen] = React.useState(!!defaultOpen);
  const currentValue = value !== undefined ? value : innerValue;
  const currentOpen = open !== undefined ? open : innerOpen;
  return (
    <SelectUxContext.Provider value={{ value: currentValue, open: currentOpen }}>
      <SelectPrimitive.Root
        {...props}
        value={value}
        defaultValue={defaultValue}
        onValueChange={(v) => {
          setInnerValue(v);
          onValueChange?.(v);
        }}
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={(o) => {
          setInnerOpen(o);
          onOpenChange?.(o);
        }}
      />
    </SelectUxContext.Provider>
  );
}
const SelectGroup = SelectPrimitive.Group;
const SelectValue = SelectPrimitive.Value;

const SelectTrigger = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger>
>(({ className, children, ...props }, ref) => (
  <SelectPrimitive.Trigger
    ref={ref}
    className={cn(
      "flex h-10 w-full items-center justify-between rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 [&>span]:line-clamp-1",
      className
    )}
    {...props}
  >
    {children}
    <SelectPrimitive.Icon asChild>
      <ChevronDown className="h-4 w-4 opacity-50" />
    </SelectPrimitive.Icon>
  </SelectPrimitive.Trigger>
));
SelectTrigger.displayName = SelectPrimitive.Trigger.displayName;

const SelectScrollUpButton = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.ScrollUpButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollUpButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollUpButton
    ref={ref}
    className={cn("flex cursor-default items-center justify-center py-1", className)}
    {...props}
  >
    <ChevronUp className="h-4 w-4" />
  </SelectPrimitive.ScrollUpButton>
));
SelectScrollUpButton.displayName = SelectPrimitive.ScrollUpButton.displayName;

const SelectScrollDownButton = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.ScrollDownButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollDownButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollDownButton
    ref={ref}
    className={cn("flex cursor-default items-center justify-center py-1", className)}
    {...props}
  >
    <ChevronDown className="h-4 w-4" />
  </SelectPrimitive.ScrollDownButton>
));
SelectScrollDownButton.displayName = SelectPrimitive.ScrollDownButton.displayName;

/** Visible text of an item's children — used for search when no `textValue` is given. */
function nodeText(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join(" ");
  if (React.isValidElement(node)) return nodeText((node.props as { children?: React.ReactNode }).children);
  return "";
}

/** Flattens fragments / arrays so items rendered via `.map()` or fragments are all visible to the ordering logic. */
function flattenChildren(children: React.ReactNode): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  React.Children.forEach(children, (child) => {
    if (React.isValidElement(child) && child.type === React.Fragment) out.push(...flattenChildren((child.props as { children?: React.ReactNode }).children));
    else if (child !== null && child !== undefined && child !== false) out.push(child);
  });
  return out;
}

type SelectContentProps = React.ComponentPropsWithoutRef<typeof SelectPrimitive.Content> & {
  /** Search input (default on). */
  searchable?: boolean;
  searchPlaceholder?: string;
};

const SelectContent = React.forwardRef<React.ElementRef<typeof SelectPrimitive.Content>, SelectContentProps>(
  ({ className, children, position = "popper", searchable = true, searchPlaceholder = "Search…", ...props }, ref) => {
    const { value, open } = React.useContext(SelectUxContext);
    const [query, setQuery] = React.useState("");
    const inputRef = React.useRef<HTMLInputElement>(null);
    const contentRef = React.useRef<HTMLDivElement | null>(null);
    React.useEffect(() => {
      if (!open) {
        setQuery("");
        return;
      }
      if (!searchable) return;
      // Radix focuses the selected option after positioning; take focus for
      // the search input right after that (two frames), without scrolling.
      let f2 = 0;
      const f1 = requestAnimationFrame(() => {
        f2 = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      });
      return () => {
        cancelAnimationFrame(f1);
        cancelAnimationFrame(f2);
      };
    }, [open, searchable]);

    // Closed: render the children untouched (Radix still mounts them so
    // SelectValue can show the selected label). Open: search + selected first.
    let body: React.ReactNode = children;
    let nothingMatches = false;
    if (open) {
      const flat = flattenChildren(children);
      const isItem = (n: React.ReactNode): n is React.ReactElement<SelectItemProps> => React.isValidElement(n) && n.type === SelectItem;
      const items = flat.filter(isItem);
      const others = flat.filter((n) => !isItem(n));
      const matching = items.filter((it) => it.props.value === value || matchesSearch(query, [it.props.textValue, nodeText(it.props.children)]));
      const { selected, available } = orderSelectedFirst(matching, (it) => it.props.value === value);
      nothingMatches = query.trim() !== "" && matching.every((it) => it.props.value === value) && !items.some((it) => it.props.value !== value && matchesSearch(query, [it.props.textValue, nodeText(it.props.children)]));
      body = (
        <>
          {selected}
          {selected.length > 0 && available.length > 0 && <SelectPrimitive.Separator className="-mx-1 my-1 h-px bg-muted" data-select-divider="" />}
          {available}
          {query.trim() === "" && others}
        </>
      );
    }

    return (
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          ref={(node) => {
            contentRef.current = node;
            if (typeof ref === "function") ref(node);
            else if (ref) (ref as React.MutableRefObject<HTMLDivElement | null>).current = node;
          }}
          className={cn(
            "relative z-50 max-h-96 min-w-[8rem] overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-md data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
            position === "popper" &&
              "data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1",
            className
          )}
          position={position}
          {...props}
        >
          {searchable && (
            <div className="flex items-center gap-1.5 border-b px-2" data-select-search="">
              <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder.replace(/…|\.\.\.$/, "") || "Search"}
                className="h-8 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                autoComplete="off"
                onKeyDown={(e) => {
                  const options = () => Array.from(contentRef.current?.querySelectorAll<HTMLElement>('[role="option"]:not([data-disabled])') ?? []);
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    e.stopPropagation();
                    options()[0]?.focus();
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    e.stopPropagation();
                    const first = options().find((o) => o.getAttribute("data-state") !== "checked") ?? options()[0];
                    if (first) {
                      first.focus();
                      first.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
                    }
                  } else if (e.key !== "Escape" && e.key !== "Tab") {
                    // Keep typing in the box — never trigger Radix's typeahead / item focus.
                    e.stopPropagation();
                  }
                }}
              />
            </div>
          )}
          <SelectScrollUpButton />
          <SelectPrimitive.Viewport
            className={cn(
              "p-1",
              position === "popper" &&
                "h-[var(--radix-select-trigger-height)] w-full min-w-[var(--radix-select-trigger-width)]"
            )}
          >
            {body}
            {open && nothingMatches && <p className="px-2 py-1.5 text-xs text-muted-foreground">No options match &quot;{query.trim()}&quot;.</p>}
          </SelectPrimitive.Viewport>
          <SelectScrollDownButton />
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    );
  }
);
SelectContent.displayName = SelectPrimitive.Content.displayName;

const SelectLabel = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Label>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Label
    ref={ref}
    className={cn("py-1.5 pl-8 pr-2 text-sm font-semibold", className)}
    {...props}
  />
));
SelectLabel.displayName = SelectPrimitive.Label.displayName;

type SelectItemProps = React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item>;

const SelectItem = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Item>,
  SelectItemProps
>(({ className, children, ...props }, ref) => (
  <SelectPrimitive.Item
    ref={ref}
    className={cn(
      "relative flex w-full cursor-default select-none items-center rounded-sm py-1.5 pl-8 pr-2 text-sm outline-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
      className
    )}
    {...props}
  >
    <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
      <SelectPrimitive.ItemIndicator>
        <Check className="h-4 w-4" />
      </SelectPrimitive.ItemIndicator>
    </span>
    <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
  </SelectPrimitive.Item>
));
SelectItem.displayName = SelectPrimitive.Item.displayName;

const SelectSeparator = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Separator
    ref={ref}
    className={cn("-mx-1 my-1 h-px bg-muted", className)}
    {...props}
  />
));
SelectSeparator.displayName = SelectPrimitive.Separator.displayName;

export {
  Select,
  SelectGroup,
  SelectValue,
  SelectTrigger,
  SelectContent,
  SelectLabel,
  SelectItem,
  SelectSeparator,
  SelectScrollUpButton,
  SelectScrollDownButton,
};
