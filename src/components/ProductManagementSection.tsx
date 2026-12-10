
import { cs, currencyCode } from '@/lib/currency';
import { useEffect, useMemo, useRef, useState } from "react";
import { clinicEnd, clinicStart, formatSlot, isDoctorProduct, sortByShowOrder, useTimeSlots, WEEKDAY_SHORT } from '@/lib/appointments';
import { Plus, Package, Edit, Archive, X, Trash2, Search, ChevronDown, ChevronRight, Upload } from "lucide-react";
import { createProduct, deleteProduct, fetchProducts, updateProduct } from "@/lib/pos-api";
import { IngredientUnit, Product } from "@/lib/pos-types";
import { useToast } from "@/lib/toast";
import { resolveProductImage } from "@/lib/food-images";
import { useLanguage } from "@/i18n";

// Products that share the same name+category are different "variations" of
// the same menu item (e.g. Pizza Small/Medium/Large are 3 separate Product
// documents). The directory list groups them into one row per item, with
// variations expandable underneath - mirrors the grouping used on the POS
// screen so editing matches what staff see when ringing up an order.
type ProductGroup = {
  key: string;
  name: string;
  category: string;
  company?: string;
  image?: string;
  isDeal: boolean;
  variations: Product[];
};

// Longest side an uploaded product photo is resized down to before it's
// stored as a data: URI - keeps the resulting string (and the eventual
// Mongo document + every page that has to send/render it) small, while
// still looking sharp as a product-card/cart thumbnail. Never upscales a
// smaller source image.
const MAX_UPLOAD_DIMENSION = 480;

// Reads an image File picked from the device, downsizes it on an offscreen
// <canvas> so its longest side is ~MAX_UPLOAD_DIMENSION px (preserving
// aspect ratio), and returns it as a compressed JPEG data: URI. That string
// is set directly as the existing `image` field - no upload endpoint, no
// separate storage - so it's just an ordinary string value handled by the
// existing save/display path (see resolveProductImage in food-images.ts,
// which treats a data: URI as a highest-priority custom image and falls
// back to a generic placeholder when `image` is empty).
function resizeImageToDataUrl(file: File, t: (key: string, vars?: Record<string, string | number>) => string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith("image/")) {
      reject(new Error(t("productManagement.imageErrors.invalidFileType")));
      return;
    }

    const reader = new FileReader();
    reader.onerror = () => reject(new Error(t("productManagement.imageErrors.readFailed")));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error(t("productManagement.imageErrors.invalidImage")));
      img.onload = () => {
        const scale = Math.min(1, MAX_UPLOAD_DIMENSION / Math.max(img.width, img.height));
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          reject(new Error(t("productManagement.imageErrors.processFailed")));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", 0.75));
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  });
}

export function ProductManagementSection({
  title,
  description,
  cardClassName = "rounded-[28px] border border-slate-200 bg-white p-6",
}: {
  title?: string;
  description?: string;
  cardClassName?: string;
}) {
  const { confirm, popup } = useToast();
  const { t } = useLanguage();
  // Falls back to the translated defaults when the caller doesn't pass its
  // own title/description - see the same pattern used for every other
  // translated section.
  const resolvedTitle = title ?? t("productManagement.title");
  const resolvedDescription = description ?? t("productManagement.description");
  const [products, setProducts] = useState<Product[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  // Success confirmations only now - every error (validation or otherwise)
  // routes through the shared popup() from useToast instead, so it's never
  // missed as a quiet inline banner above the fold.
  const [statusMessage, setStatusMessage] = useState<{ tone: "success"; text: string } | null>(null);

  // General Form states
  const [editingId, setEditingId] = useState<string | number | null>(null);
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [qty, setQty] = useState("");
  const [category, setCategory] = useState("");
  // Company/brand name (e.g. "Engro", "Fauji", "FFC") - shared by every
  // variation of a group, same as category/image - see Product.company's
  // own comment in pos-types.ts/backend/models/Product.js.
  const [company, setCompany] = useState("");
  const [image, setImage] = useState("");
  const [variation, setVariation] = useState("Standard");
  // Product Code / SKU: optional, typed or barcode-scanned on the POS
  // screen to instantly add this exact product/deal to the cart - see
  // POSPage.tsx's product-code entry box.
  const [productCode, setProductCode] = useState("");
  const [workAs, setWorkAs] = useState("");
  const workAsRef = useRef<HTMLTextAreaElement | null>(null);
  // Work As editor buttons: **bold** around the selection, or insert text.
  function wrapWorkAs(mark: string) {
    const el = workAsRef.current;
    if (!el) return;
    const { selectionStart: a, selectionEnd: b } = el;
    const picked = workAs.slice(a, b) || "text";
    const next = `${workAs.slice(0, a)}${mark}${picked}${mark}${workAs.slice(b)}`;
    setWorkAs(next.slice(0, 600));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(a + mark.length, a + mark.length + picked.length);
    });
  }
  function insertWorkAs(text: string) {
    const el = workAsRef.current;
    const at = el ? el.selectionStart : workAs.length;
    const next = `${workAs.slice(0, at)}${text}${workAs.slice(el ? el.selectionEnd : at)}`;
    setWorkAs(next.slice(0, 600));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + text.length, at + text.length);
    });
  }
  // Note / extra details - shown to patients on the online appointment
  // page only (the card's "Details"). Saved as Product.description.
  const [notes, setNotes] = useState("");
  // The photo the edited entry had when the form opened - an unchanged photo
  // is not sent again, so it can't undo a photo saved from an option row.
  const [loadedImage, setLoadedImage] = useState("");
  // Weekly schedule - days (0=Sun..6=Sat, none = every day) and hours.
  const [workDays, setWorkDays] = useState<number[]>([]);
  const [workStart, setWorkStart] = useState("");
  const [workEnd, setWorkEnd] = useState("");
  // For a Service: which Drs can do it (empty = any Dr).
  const [serviceDoctors, setServiceDoctors] = useState<string[]>([]);
  // Show order on POS / online (1 first) and "patients can't book online".
  const [sortOrder, setSortOrder] = useState("");
  const [bookingOff, setBookingOff] = useState(false);
  // Service options (e.g. which tooth for a Crown): ticked -> the service is
  // saved as one entry per option (each its own name, price, photo). The
  // patient / POS then ticks one or more options; each is a bill line.
  const [hasOptions, setHasOptions] = useState(false);
  const [options, setOptions] = useState<Array<{ name: string; price: string; image: string }>>([{ name: '', price: '', image: '' }]);
  const [optionBusy, setOptionBusy] = useState(false);
  // Name/category of the entry being edited, as it was - its sibling
  // options get the shared details (schedule, Drs, note...) too.
  const [editingGroup, setEditingGroup] = useState<{ name: string; category: string } | null>(null);
  const [allDrNames, setAllDrNames] = useState<string[]>([]);
  useEffect(() => {
    void fetchProducts()
      .then((result) => {
        const names = [...new Set((result?.products || []).filter((p) => isDoctorProduct(p)).map((p) => p.name))].sort();
        setAllDrNames(names);
      })
      .catch(() => undefined);
  }, []);
  // Time choices follow the clinic hours set in Settings.
  const clinicSlots = useTimeSlots();
  // How this product is counted/measured - reused from Ingredient's own
  // unit list (see backend/models/Product.js's own comment) so a newly
  // added product's auto-created Stock entry is tracked in the same unit.
  const [unit, setUnit] = useState<IngredientUnit>("pcs");

  // Deal fields (isDeal/dealItems/description) no longer have any creation
  // or editing UI here (see "Create Deal" removal) - but an existing Deal
  // product can still be opened via the regular Edit button (it's just
  // treated as a normal product: name/price/category/image are editable,
  // its deal composition isn't). Whatever it already had is captured here
  // on edit-open and passed straight back through unchanged on save, so
  // saving an edit never silently strips a product's deal status/items.
  const [preservedDealFields, setPreservedDealFields] = useState<{ isDeal: boolean; dealItems: string[]; description: string }>({
    isDeal: false,
    dealItems: [],
    description: "",
  });
  // Manual photo upload (see resizeImageToDataUrl above) - imageFileInputRef
  // is the hidden <input type="file"> the "Upload Photo" button clicks.
  const imageFileInputRef = useRef<HTMLInputElement>(null);
  const [isUploadingImage, setIsUploadingImage] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearch(searchQuery);
    }, 300);
    return () => clearTimeout(handler);
  }, [searchQuery]);

  useEffect(() => {
    void loadProducts(debouncedSearch);
  }, [debouncedSearch]);

  async function loadProducts(search?: string) {
    try {
      setIsLoading(true);
      const result = await fetchProducts(search);
      setProducts(result?.products || []);
      if (!search) {
        setCategories(result?.categories || ["Burgers", "Drinks", "Deals", "Sides", "Pizzas"]);
      }
    } catch (error) {
      popup({ tone: "error", title: t("productManagement.toasts.loadFailedTitle"), message: error instanceof Error ? error.message : t("productManagement.toasts.loadFailedFallback") });
    } finally {
      setIsLoading(false);
    }
  }

  function resetForm() {
    setEditingId(null);
    setName("");
    setPrice("");
    setQty("");
    setCategory("");
    setCompany("");
    setImage("");
    setVariation("Standard");
    setProductCode("");
    setWorkAs("");
    setNotes("");
    setWorkDays([]);
    setWorkStart("");
    setWorkEnd("");
    setServiceDoctors([]);
    setSortOrder("");
    setBookingOff(false);
    setHasOptions(false);
    setOptions([{ name: '', price: '', image: '' }]);
    setEditingGroup(null);
    setUnit("pcs");
    setPreservedDealFields({ isDeal: false, dealItems: [], description: "" });
  }

  function getBasePayload() {
    return {
      name: name.trim(),
      category: category.trim(),
      company: company.trim(),
      image: image,
      color: "bg-indigo-500",
      workAs: workAs.trim(),
      workDays,
      workStart,
      workEnd,
      serviceDoctors: isDoctorProduct({ name, category }) ? [] : serviceDoctors,
      sortOrder: Math.max(0, Math.floor(Number(sortOrder) || 0)),
      onlineBookingOff: bookingOff,
      unit,
      // Preserved as-is from whatever was already on the product being
      // edited (or the "not a deal" defaults for a brand new product) -
      // there's no UI here to change these anymore, see preservedDealFields.
      description: notes.trim(),
      isDeal: preservedDealFields.isDeal,
      dealItems: preservedDealFields.dealItems,
    };
  }

  async function handleSaveProduct() {
    if (!name.trim()) {
      popup({ tone: "error", title: t("productManagement.toasts.missingInfoTitle"), message: t("productManagement.toasts.nameRequired") });
      return;
    }

    if (!category.trim()) {
      popup({ tone: "error", title: t("productManagement.toasts.missingInfoTitle"), message: t("productManagement.toasts.categoryRequired") });
      return;
    }

    // New service with options: one entry per option, no main price.
    if (!editingId && hasOptions && !isDoctorProduct({ name, category })) {
      const list = options.map((o) => ({ ...o, name: o.name.trim() })).filter((o) => o.name);
      if (list.length === 0) {
        popup({ tone: "error", title: t("productManagement.toasts.missingInfoTitle"), message: "Add at least one option (name and price)." });
        return;
      }
      if (list.some((o) => !o.price || Number(o.price) < 0)) {
        popup({ tone: "error", title: t("productManagement.toasts.missingInfoTitle"), message: "Every option needs a price." });
        return;
      }
      if (new Set(list.map((o) => o.name.toLowerCase())).size !== list.length) {
        popup({ tone: "error", title: t("productManagement.toasts.missingInfoTitle"), message: "Two options have the same name." });
        return;
      }
      try {
        setIsSaving(true);
        const createdList: Product[] = [];
        for (const option of list) {
          const created = await createProduct({ ...getBasePayload(), image: option.image || image, price: Number(option.price), stock: 0, variation: option.name, productCode: "" });
          if (created) createdList.push(created);
        }
        setProducts((prev) => [...prev, ...createdList]);
        setStatusMessage({ tone: "success", text: `"${name.trim()}" added with ${createdList.length} option${createdList.length === 1 ? "" : "s"}.` });
        resetForm();
      } catch (error) {
        popup({ tone: "error", title: t("productManagement.toasts.saveFailedTitle"), message: error instanceof Error ? error.message : t("productManagement.toasts.saveFailedFallback") });
      } finally {
        setIsSaving(false);
      }
      return;
    }

    if (!price) {
      popup({ tone: "error", title: t("productManagement.toasts.missingInfoTitle"), message: t("productManagement.toasts.priceRequired") });
      return;
    }

    try {
      setIsSaving(true);

      if (editingId) {
        const base: Partial<ReturnType<typeof getBasePayload>> = getBasePayload();
        if (image === loadedImage) delete base.image;
        const payload = {
          ...base,
          price: Number(price),
          stock: qty ? Number(qty) : 0,
          variation,
          productCode: productCode.trim(),
        };
        const updated = await updateProduct(editingId, payload as Parameters<typeof updateProduct>[1]);
        if (updated) {
          // Options of the same service share everything but name/price/photo.
          const siblings = editingGroup ? products.filter((p) => p.id !== editingId && p.name === editingGroup.name && p.category === editingGroup.category) : [];
          const { image: _ownImage, ...shared } = getBasePayload();
          void _ownImage;
          const syncedSiblings = (await Promise.all(siblings.map((p) => updateProduct(p.id, shared).catch(() => null)))).filter(Boolean) as Product[];
          setProducts((prev) => prev.map((p) => (p.id === editingId ? updated : syncedSiblings.find((x) => x.id === p.id) || p)));
          setStatusMessage({ tone: "success", text: t("productManagement.toasts.productUpdated", { name: updated.name }) });
          resetForm();
        }
      } else {
        const payload = {
          ...getBasePayload(),
          price: Number(price),
          stock: qty ? Number(qty) : 0,
          variation: "Standard",
          productCode: productCode.trim(),
        };
        const created = await createProduct(payload);
        if (created) {
          setProducts((prev) => [...prev, created]);
          setStatusMessage({ tone: "success", text: t("productManagement.toasts.productAdded", { name: created.name }) });
          resetForm();
        }
      }
    } catch (error) {
      popup({ tone: "error", title: t("productManagement.toasts.saveFailedTitle"), message: error instanceof Error ? error.message : t("productManagement.toasts.saveFailedFallback") });
    } finally {
      setIsSaving(false);
    }
  }

  function handleEditClick(product: Product) {
    setEditingId(product.id);
    setEditingGroup({ name: product.name, category: product.category });
    setName(product.name);
    setPrice(product.price.toString());
    setQty(product.stock > 0 ? product.stock.toString() : "");
    setImage(product.image || "");
    setLoadedImage(product.image || "");
    setProductCode(product.productCode || "");
    setWorkAs(product.workAs || "");
    setNotes(product.description || "");
    setWorkDays(product.workDays || []);
    setWorkStart(product.workStart || "");
    setWorkEnd(product.workEnd || "");
    setServiceDoctors(product.serviceDoctors || []);
    setSortOrder(product.sortOrder ? String(product.sortOrder) : "");
    setBookingOff(Boolean(product.onlineBookingOff));
    setCategory(product.category);
    setCompany(product.company || "");
    setUnit(product.unit || "pcs");
    setVariation(product.variation || "Standard");
    // Carry through whatever deal-only fields this product already had
    // (there's no UI here to change them) so saving doesn't strip an
    // existing Deal's isDeal/dealItems - see preservedDealFields above.
    setPreservedDealFields({
      isDeal: !!product.isDeal,
      dealItems: product.dealItems || [],
      description: product.description || "",
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function handleDeleteVariation(product: Product) {
    const label = product.variation && product.variation !== "Standard" ? `${product.name} (${product.variation})` : product.name;
    const confirmed = await confirm(t("productManagement.toasts.deleteConfirmMessage", { label }), {
      title: t("productManagement.toasts.deleteConfirmTitle"),
      confirmText: t("common.delete"),
      tone: "danger",
    });
    if (!confirmed) {
      return;
    }
    try {
      await deleteProduct(product.id);
      setProducts((prev) => prev.filter((p) => p.id !== product.id));
      setStatusMessage({ tone: "success", text: t("productManagement.toasts.deletedMessage", { label }) });
      if (editingId === product.id) {
        resetForm();
      }
    } catch (error) {
      popup({ tone: "error", title: t("productManagement.toasts.deleteFailedTitle"), message: error instanceof Error ? error.message : t("productManagement.toasts.deleteFailedFallback") });
    }
  }

  // A service with options: delete it together with ALL its options.
  async function handleDeleteGroup(group: ProductGroup) {
    const confirmed = await confirm(`Delete "${group.name}" and all its ${group.variations.length} options? This cannot be undone.`, {
      title: t("productManagement.toasts.deleteConfirmTitle"),
      confirmText: t("common.delete"),
      tone: "danger",
    });
    if (!confirmed) return;
    const removed: Array<string | number> = [];
    try {
      for (const v of group.variations) {
        await deleteProduct(v.id);
        removed.push(v.id);
      }
      setStatusMessage({ tone: "success", text: `"${group.name}" and its options were deleted.` });
    } catch (error) {
      popup({ tone: "error", title: t("productManagement.toasts.deleteFailedTitle"), message: error instanceof Error ? error.message : t("productManagement.toasts.deleteFailedFallback") });
    } finally {
      setProducts((prev) => prev.filter((p) => !removed.includes(p.id)));
      if (editingId && removed.includes(editingId)) resetForm();
    }
  }

  // One option changed from the edit panel (name / price / photo).
  async function handleUpdateOption(product: Product, row: { name: string; price: string; image: string }) {
    const updated = await updateProduct(product.id, { variation: row.name.trim(), price: Number(row.price), image: row.image });
    if (updated) {
      setProducts((prev) => prev.map((p) => (p.id === product.id ? updated : p)));
      setStatusMessage({ tone: "success", text: `Option "${row.name.trim()}" updated.` });
      return true;
    }
    return false;
  }

  // Handles a file picked (or dropped) via the "Upload Photo" button/input -
  // resizes it client-side and sets the resulting data: URI as the form's
  // `image` string.
  async function handleImageFileSelected(file: File | null) {
    if (!file) return;
    try {
      setIsUploadingImage(true);
      const dataUrl = await resizeImageToDataUrl(file, t);
      setImage(dataUrl);
    } catch (error) {
      popup({ tone: "error", title: t("productManagement.toasts.photoFailedTitle"), message: error instanceof Error ? error.message : t("productManagement.toasts.photoFailedFallback") });
    } finally {
      setIsUploadingImage(false);
      if (imageFileInputRef.current) imageFileInputRef.current.value = "";
    }
  }

  function toggleGroup(key: string) {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  // Shows every product, including any existing Deals (with their own "Deal
  // Bundle" badge/read-only item list below) - there's no separate Deal
  // creation mode to filter by anymore, so this is just one combined
  // directory an admin can view/search/edit from.
  const directoryGroups = useMemo<ProductGroup[]>(() => {
    const map = new Map<string, ProductGroup>();
    const order: string[] = [];
    // Reversed so the oldest-created item of each group appears first,
    // matching the previous (ungrouped) directory ordering.
    for (const p of [...products].reverse()) {
      const key = p.isDeal ? `deal:${p.id}` : `${p.category}::${p.name}`;
      let group = map.get(key);
      if (!group) {
        group = { key, name: p.name, category: p.category, company: p.company, image: p.image, isDeal: !!p.isDeal, variations: [] };
        map.set(key, group);
        order.push(key);
      }
      group.variations.push(p);
    }
    return sortByShowOrder(order.map((key) => map.get(key)!));
  }, [products]);

  return (
    <div className={cardClassName}>
      <div className="flex items-center gap-2 mb-4">
        <Package size={18} className="text-indigo-600" />
        <h3 className="text-lg font-black text-slate-900">{resolvedTitle}</h3>
      </div>
      <p className="max-w-2xl text-sm text-slate-500 mb-6">{resolvedDescription}</p>

      {statusMessage ? (
        <div className="mb-5 flex items-center justify-between rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
          {statusMessage.text}
          <button onClick={() => setStatusMessage(null)} className="font-bold opacity-70 hover:opacity-100">×</button>
        </div>
      ) : null}

      <div className="rounded-[32px] border border-slate-100 bg-slate-50 p-6 space-y-6 shadow-sm">

        {editingId && (
          <h4 className="text-sm font-black uppercase text-indigo-600 tracking-wider flex items-center gap-2 border-b border-indigo-100 pb-3">
            <Edit size={16} /> {t("productManagement.editHeading.single")}
          </h4>
        )}

        {/* Category comes first on purpose - it's the top of the hierarchy
            (Category -> Sub Category/Item -> Sizes) a menu naturally follows,
            e.g. "Pizza" -> "Behari Kabab" -> Small/Medium/Large. Existing
            categories are one tap away as chips so building out a menu
            doesn't mean retyping "Pizza" for every single item. */}
        <div className="space-y-2">
          <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1">{t("common.category")}</label>
          <input
            type="text"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            list="categories-list"
            placeholder={t("productManagement.fields.categoryPlaceholder")}
            className="w-full rounded-2xl border-none ring-1 ring-slate-200 bg-white px-4 py-3.5 text-sm font-bold shadow-sm outline-none focus:ring-2 focus:ring-indigo-500 transition-all"
          />
          <datalist id="categories-list">
            {categories.map((c, i) => (
              <option key={i} value={c} />
            ))}
          </datalist>
          {categories.filter((c) => c !== "All").length > 0 ? (
            <div className="flex flex-wrap gap-2 pt-1">
              {categories.filter((c) => c !== "All").map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setCategory(c)}
                  className={`rounded-full px-3.5 py-1.5 text-[11px] font-black transition-all ${category === c ? "bg-indigo-600 text-white shadow-sm" : "bg-white text-slate-500 ring-1 ring-slate-200 hover:ring-indigo-300 hover:text-indigo-600"}`}
                >
                  {c}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {/* Company field removed - a clinic only needs the Dr & Service name. */}
        <div className="grid grid-cols-1 gap-5">
          <div className="space-y-2">
            <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1">
              {t("productManagement.fields.productName")}
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("productManagement.fields.productNamePlaceholder")}
              className="w-full rounded-2xl border-none ring-1 ring-slate-200 bg-white px-4 py-3.5 text-sm font-bold shadow-sm outline-none focus:ring-2 focus:ring-indigo-500 transition-all"
            />
            <p className="text-[10px] font-bold text-slate-400 ml-1">{t("productManagement.fields.productNameHint", { category: category || t("common.category") })}</p>
          </div>
          <div className="space-y-2">
            <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1">
              {t("productManagement.fields.workAs")}
            </label>
            {/* Several lines (degrees, speciality, registration no.) -
                **text** prints bold. Line 1 shows on the online card; all
                lines print under the Dr's name on the prescription. */}
            <div className="flex flex-wrap gap-1.5">
              {[
                ['B', 'Bold', () => wrapWorkAs('**')],
                ['↵', 'New line', () => insertWorkAs('\n')],
                ['•', 'Bullet', () => insertWorkAs('\n• ')],
              ].map(([label, title, run]) => (
                <button key={title as string} type="button" title={title as string} onMouseDown={(e) => e.preventDefault()} onClick={run as () => void} className="rounded-lg bg-white px-2.5 py-1 text-xs font-black text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50">
                  {label as string}
                </button>
              ))}
            </div>
            <textarea
              ref={workAsRef}
              value={workAs}
              maxLength={600}
              rows={4}
              onChange={(e) => setWorkAs(e.target.value)}
              placeholder={"e.g.\nBDS, MDS (Orthodontics)\nConsultant Orthodontist\nPMDC Reg. No. 12345-D"}
              className="w-full resize-y rounded-2xl border-none ring-1 ring-slate-200 bg-white px-4 py-3.5 text-sm font-bold leading-6 shadow-sm outline-none focus:ring-2 focus:ring-indigo-500 transition-all"
            />
            <p className="text-[10px] font-bold text-slate-400 ml-1">One line each for degree, speciality, registration no. Select text and press B for bold. All lines print under the Dr&apos;s name on the prescription; the first line shows on the online appointment card.</p>
          </div>
          <div className="space-y-2">
            <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1">
              Note / Extra details
            </label>
            <textarea
              value={notes}
              maxLength={600}
              rows={3}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. 10+ years experience, braces & implants specialist, please bring old X-rays"
              className="w-full resize-y rounded-2xl border-none ring-1 ring-slate-200 bg-white px-4 py-3.5 text-sm font-bold shadow-sm outline-none focus:ring-2 focus:ring-indigo-500 transition-all"
            />
            <p className="text-[10px] font-bold text-slate-400 ml-1">Shown only to patients on the online appointment page, under &quot;Details&quot; on this card. Not printed on any slip.</p>
          </div>
          <div className="space-y-2">
            <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1">Show order (number)</label>
            <input
              type="number"
              min={0}
              step={1}
              inputMode="numeric"
              value={sortOrder}
              onChange={(e) => setSortOrder(e.target.value.replace(/[^0-9]/g, ""))}
              placeholder="e.g. 1"
              className="w-full rounded-2xl border-none ring-1 ring-slate-200 bg-white px-4 py-3.5 text-sm font-bold shadow-sm outline-none focus:ring-2 focus:ring-indigo-500 transition-all"
            />
            <p className="text-[10px] font-bold text-slate-400 ml-1">Order on POS and the online appointment page: 1 shows first, then 2, 3... Empty = after the numbered ones.</p>
          </div>
          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-2xl bg-white px-4 py-3 ring-1 ring-slate-200">
            <span>
              <span className="block text-sm font-black text-slate-700">Stop online booking</span>
              <span className="block text-[10px] font-bold text-slate-400">On = patients see this card online but can&apos;t book it (the clinic books it from POS). POS is not affected.</span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={bookingOff}
              onClick={() => setBookingOff((v) => !v)}
              className={`relative h-6 w-11 shrink-0 rounded-full transition ${bookingOff ? "bg-rose-500" : "bg-slate-300"}`}
            >
              <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${bookingOff ? "left-[22px]" : "left-0.5"}`} />
            </button>
          </label>
          {/* For a Service: the Drs who can do it. On POS and the online page
              the patient picks one of them, and the appointment is booked
              in that Dr's own time slots. */}
          {name.trim() && !isDoctorProduct({ name, category }) ? (
            <div className="space-y-2">
              <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1">Drs who do this service</label>
              {allDrNames.length === 0 ? (
                <p className="text-[11px] font-bold text-amber-600 ml-1">No Drs added yet - add your Drs first (category "Drs").</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {allDrNames.map((dr) => {
                    const on = serviceDoctors.includes(dr);
                    return (
                      <button
                        key={dr}
                        type="button"
                        onClick={() => setServiceDoctors((prev) => (on ? prev.filter((d) => d !== dr) : [...prev, dr]))}
                        className={`rounded-xl px-3.5 py-2 text-xs font-black transition ${on ? "bg-indigo-600 text-white shadow" : "bg-white text-slate-500 ring-1 ring-slate-200 hover:bg-slate-50"}`}
                      >
                        {dr}
                      </button>
                    );
                  })}
                </div>
              )}
              <p className="text-[10px] font-bold text-slate-400 ml-1">
                {serviceDoctors.length === 0
                  ? "None picked = any Dr can do it. The appointment is booked in the picked Dr's time slots."
                  : `Only ${serviceDoctors.join(", ")} can be picked for this service.`}
              </p>
            </div>
          ) : null}
          {/* Weekly schedule - which days and hours this Dr/Service can be
              booked. POS and the online page only offer these. One-off
              leave is set on the Dr Availability page. */}
          <div className="space-y-2">
            <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1">Available Days</label>
            <div className="flex flex-wrap gap-1.5">
              {WEEKDAY_SHORT.map((label, day) => {
                const on = workDays.includes(day);
                return (
                  <button
                    key={label}
                    type="button"
                    onClick={() => setWorkDays((prev) => (on ? prev.filter((d) => d !== day) : [...prev, day].sort((a, b) => a - b)))}
                    className={`rounded-xl px-3.5 py-2 text-xs font-black transition ${on ? "bg-indigo-600 text-white shadow" : "bg-white text-slate-500 ring-1 ring-slate-200 hover:bg-slate-50"}`}
                  >
                    {label}
                  </button>
                );
              })}
              {workDays.length > 0 ? (
                <button type="button" onClick={() => setWorkDays([])} className="rounded-xl px-3 py-2 text-xs font-bold text-slate-400 hover:text-slate-600">
                  Every day
                </button>
              ) : null}
            </div>
            <p className="text-[10px] font-bold text-slate-400 ml-1">
              {workDays.length === 0 ? "None picked = available every day." : `Bookable only on ${workDays.map((d) => WEEKDAY_SHORT[d]).join(", ")}.`}
            </p>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1">Available From</label>
              <select
                value={workStart}
                onChange={(e) => setWorkStart(e.target.value)}
                className="w-full rounded-2xl border-none ring-1 ring-slate-200 bg-white px-4 py-3.5 text-sm font-bold shadow-sm outline-none focus:ring-2 focus:ring-indigo-500"
              >
                <option value="">Clinic opening ({formatSlot(clinicStart())})</option>
                {clinicSlots.map((slot) => (
                  <option key={slot} value={slot}>{formatSlot(slot)}</option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1">Available Until</label>
              <select
                value={workEnd}
                onChange={(e) => setWorkEnd(e.target.value)}
                className="w-full rounded-2xl border-none ring-1 ring-slate-200 bg-white px-4 py-3.5 text-sm font-bold shadow-sm outline-none focus:ring-2 focus:ring-indigo-500"
              >
                <option value="">Clinic closing ({formatSlot(clinicEnd())})</option>
                {[...clinicSlots.slice(1), clinicEnd()].map((slot) => (
                  <option key={slot} value={slot} disabled={!!workStart && slot <= workStart}>{formatSlot(slot)}</option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {/* Price, Unit, Quantity, Product Code - every product is now
            single-variation only (the old "Add sizes/flavours" multi-
            variation creation flow has been removed entirely). Existing
            multi-variation products created before this change still
            display/expand correctly in the directory list below, and each
            of their variations can still be edited/deleted individually. */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5 mb-2">
          <div className="space-y-2">
            <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1">{t("common.price")}</label>
            <div className="relative">
              <span className="absolute left-4 rtl:left-auto rtl:right-4 top-1/2 -translate-y-1/2 text-slate-300 font-black text-[14px]">{currencyCode()}</span>
              <input
                type="number"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                placeholder="0.00"
                className="w-full rounded-2xl border-none ring-1 ring-slate-200 bg-white pl-12 pr-4 rtl:pl-4 rtl:pr-12 py-3.5 text-sm font-bold shadow-sm outline-none focus:ring-2 focus:ring-indigo-500 transition-all"
              />
            </div>
          </div>
          {/* Quantity and Unit fields removed - Drs/Services are not counted
              stock. New entries save as unlimited, in the default unit;
              editing an older entry keeps whatever values it already had. */}
          <div className="space-y-2">
            <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1">{t("productManagement.fields.productCode")}</label>
            <input
              type="text"
              value={productCode}
              onChange={(e) => setProductCode(e.target.value)}
              placeholder={t("productManagement.fields.productCodePlaceholder")}
              className="w-full rounded-2xl border-none ring-1 ring-slate-200 bg-white px-4 py-3.5 text-sm font-bold shadow-sm outline-none focus:ring-2 focus:ring-indigo-500 transition-all"
            />
          </div>
          {editingId && (
            <div className="space-y-2 md:col-span-2">
              <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1">{t("productManagement.fields.variationName")}</label>
              <input
                type="text"
                value={variation}
                onChange={(e) => setVariation(e.target.value)}
                placeholder={t("productManagement.fields.variationNamePlaceholder")}
                className="w-full rounded-2xl border-none ring-1 ring-slate-200 bg-white px-4 py-3.5 text-sm font-bold shadow-sm outline-none focus:ring-2 focus:ring-indigo-500 transition-all"
              />
            </div>
          )}
        </div>

        {/* Product Photo - manual upload only (the old preset restaurant-
            icon grid - burgers, pizza slices, etc. - was removed as not
            relevant to every business; resolveProductImage still falls back
            to a clean generic placeholder when a product has no photo). */}
        <div className="pt-2">
          <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest ml-1 block mb-3">{t("productManagement.photo.label")}</label>
          <div className="flex flex-wrap items-center gap-4 rounded-2xl border border-dashed border-slate-300 bg-white p-4">
            <div className="h-16 w-16 shrink-0 overflow-hidden rounded-2xl border border-slate-100 bg-slate-50">
              <img
                src={resolveProductImage({ image, name, category })}
                alt={t("productManagement.photo.previewAlt")}
                className="h-full w-full object-cover"
              />
            </div>
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => imageFileInputRef.current?.click()}
                  disabled={isUploadingImage}
                  className="inline-flex items-center gap-2 text-[11px] uppercase tracking-wider font-black text-indigo-700 bg-indigo-100 hover:bg-indigo-200 px-4 py-2.5 rounded-xl transition-colors shadow-sm disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Upload size={14} /> {isUploadingImage ? t("productManagement.photo.processing") : t("productManagement.photo.upload")}
                </button>
                {image ? (
                  <button
                    type="button"
                    onClick={() => setImage("")}
                    className="inline-flex items-center gap-2 text-[11px] uppercase tracking-wider font-black text-rose-600 bg-rose-50 hover:bg-rose-100 px-4 py-2.5 rounded-xl transition-colors shadow-sm"
                  >
                    <X size={14} /> {t("productManagement.photo.remove")}
                  </button>
                ) : null}
              </div>
              <input
                ref={imageFileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => void handleImageFileSelected(e.target.files?.[0] ?? null)}
              />
              <p className="text-[10px] font-bold text-slate-400">{t("productManagement.photo.hint")}</p>
            </div>
          </div>
        </div>

        {/* Service options (e.g. Crown -> Tooth 1 upper, Tooth 2 ...) */}
        {!isDoctorProduct({ name, category }) && !preservedDealFields.isDeal ? (
          <ServiceOptionsPanel
            editing={Boolean(editingId)}
            serviceName={name}
            existing={editingId ? products.filter((p) => p.name === name && p.category === category) : []}
            hasOptions={hasOptions}
            setHasOptions={setHasOptions}
            options={options}
            setOptions={setOptions}
            busy={optionBusy}
            t={t}
            onUpdateOption={handleUpdateOption}
            onDeleteOption={handleDeleteVariation}
            onAddToExisting={async (option) => {
              setOptionBusy(true);
              try {
                const created = await createProduct({ ...getBasePayload(), image: option.image || image, price: Number(option.price), stock: 0, variation: option.name, productCode: "" });
                if (created) {
                  setProducts((prev) => [...prev, created]);
                  setStatusMessage({ tone: "success", text: `Option "${option.name}" added to ${name.trim()}.` });
                  return true;
                }
              } catch (error) {
                popup({ tone: "error", title: t("productManagement.toasts.saveFailedTitle"), message: error instanceof Error ? error.message : t("productManagement.toasts.saveFailedFallback") });
              } finally {
                setOptionBusy(false);
              }
              return false;
            }}
          />
        ) : null}

        <div className="pt-6 border-t border-slate-200 flex items-center gap-3">
          <button
            type="button"
            onClick={() => void handleSaveProduct()}
            disabled={isSaving}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-2xl border-[0.5px] border-white/30 bg-indigo-600 px-8 py-4 text-sm font-black text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60 shadow-[inset_0_1px_0_rgba(255,255,255,0.3),inset_0_-3px_7px_rgba(49,46,129,0.5)] transition-all hover:-translate-y-0.5"
          >
            {editingId ? <Edit size={16} /> : <Plus size={16} />}
            {isSaving ? t("common.saving") : (editingId ? t("productManagement.actions.updateProduct") : t("productManagement.actions.publishProduct"))}
          </button>

          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-2xl bg-slate-200 px-6 py-4 text-sm font-black text-slate-700 hover:bg-slate-300 transition-all shadow-sm"
            >
              <X size={16} />
              {t("common.cancelEdit")}
            </button>
          )}
        </div>
      </div>

      <div className="mt-10 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between mb-4 gap-3">
          <h4 className="text-xs font-black uppercase text-slate-400 tracking-wider flex items-center gap-2">
             <Package size={14} /> {t("productManagement.directory.heading", { count: directoryGroups.length })}
          </h4>
          <div className="relative w-full sm:w-64">
             <span className="absolute left-3 rtl:left-auto rtl:right-3 top-1/2 -translate-y-1/2 text-slate-400">
               <Search size={16} />
             </span>
             <input
               type="text"
               placeholder={t("productManagement.directory.searchPlaceholder")}
               value={searchQuery}
               onChange={(e) => setSearchQuery(e.target.value)}
               className="w-full rounded-[14px] border border-slate-200 bg-white pl-9 pr-4 rtl:pl-4 rtl:pr-9 py-2 text-sm font-bold outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 transition-all shadow-sm"
             />
          </div>
        </div>
        {isLoading ? <div className="rounded-[32px] bg-slate-50 px-6 py-8 text-center text-sm font-bold text-slate-500 animate-pulse border border-slate-100">{t("productManagement.directory.syncing")}</div> : null}
        {!isLoading && directoryGroups.length === 0 ? <div className="rounded-[32px] bg-slate-50 px-6 py-8 text-center text-sm font-bold text-slate-500 border border-slate-100">{t("productManagement.directory.empty")}</div> : null}

        <div className="flex flex-col gap-3">
          {!isLoading ? directoryGroups.map((group) => {
            const hasMultiple = group.variations.length > 1;
            const isExpanded = expandedGroups.has(group.key);
            const totalStock = group.variations.reduce((sum, v) => sum + (v.stock || 0), 0);
            const prices = group.variations.map((v) => v.price);
            const minPrice = Math.min(...prices);
            const maxPrice = Math.max(...prices);
            const single = group.variations[0];

            return (
              <div key={group.key} className="rounded-[24px] border border-slate-100 bg-white shadow-sm hover:border-indigo-100 hover:shadow-md transition-all group overflow-hidden">
                {/* Was one `flex items-center justify-between` row with the
                    price/stock/action block `shrink-0` on the right - on a
                    phone, that fixed-width block (plus the 56px image) left
                    the name/badges nowhere to go, and since the outer card
                    has `overflow-hidden`, the overflow got clipped instead
                    of wrapping - reading as text and icons crammed/
                    overlapping right on top of the image. Stacks into two
                    full-width rows below sm instead: image+name on top,
                    price/stock/actions underneath, wrapping freely.
                    Unchanged from sm (640px) up. */}
                <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                  <button
                    type="button"
                    onClick={() => hasMultiple && toggleGroup(group.key)}
                    className={`flex items-center gap-4 min-w-0 text-left sm:flex-1 ${hasMultiple ? "cursor-pointer" : "cursor-default"}`}
                  >
                    {hasMultiple ? (
                      <span className="text-slate-400 shrink-0">
                        {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                      </span>
                    ) : null}
                    <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-[20px] border border-slate-100 bg-slate-50">
                      <img
                        src={resolveProductImage({ image: group.image || group.variations.find((v) => v.image)?.image, name: group.name, category: group.category })}
                        alt={group.name}
                        className="h-full w-full object-cover"
                        loading="lazy"
                      />
                    </div>
                    <div className="min-w-0">
                      <div className="text-[15px] font-black text-slate-900 flex items-center gap-2 flex-wrap">
                        {group.name}
                        {hasMultiple ? (
                          <span className="bg-indigo-100 text-indigo-600 px-2 py-0.5 rounded-lg text-[10px] uppercase font-black tracking-wider">
                            {t("productManagement.directory.variationsCount", { count: group.variations.length })}
                          </span>
                        ) : (!group.isDeal && single.variation && single.variation !== "Standard" ? (
                          <span className="text-slate-400 font-bold">({single.variation})</span>
                        ) : null)}
                        {group.isDeal && <span className="bg-rose-100 text-rose-600 px-2 py-0.5 rounded-lg text-[10px] uppercase font-black tracking-wider shadow-sm">{t("productManagement.directory.dealBundle")}</span>}
                      </div>
                      <p className="text-[10px] uppercase font-bold text-slate-400 tracking-widest mt-1">
                        {group.category}{group.company ? ` · ${group.company}` : ""}{group.variations.some((v) => v.sortOrder) ? ` · #${Math.min(...group.variations.map((v) => v.sortOrder || Infinity))}` : ""}{group.variations.some((v) => v.onlineBookingOff) ? " · Online off" : ""}
                      </p>
                      {group.isDeal && single.dealItems && single.dealItems.length > 0 ? (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {single.dealItems.map((dealItemId) => {
                            const subItem = products.find(p => String(p.id) === String(dealItemId));
                            if (!subItem) return null;
                            return (
                               <span key={dealItemId} className="inline-flex items-center gap-1 text-[10px] font-bold text-slate-500 bg-slate-100 rounded-md px-2 py-1">
                                 <div className="w-1.5 h-1.5 rounded-full bg-indigo-400 opacity-60"></div>
                                 {subItem.name} {subItem.variation && subItem.variation !== 'Standard' ? `(${subItem.variation})` : ''}
                               </span>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  </button>
                  <div className="flex flex-wrap items-center justify-end gap-4 sm:shrink-0">
                    <div className="flex flex-col items-end">
                      <div className="text-[15px] font-black text-slate-900">
                        {hasMultiple ? (minPrice === maxPrice ? `${cs()}${minPrice}` : `${cs()}${minPrice} - ${maxPrice}`) : `${cs()}${single.price}`}
                      </div>
                      <div className="flex items-center gap-1 mt-1 text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                        <Archive size={10} />
                        <span>{totalStock > 0 ? t("productManagement.directory.inStock", { count: totalStock }) : t("common.unlimited")}</span>
                      </div>
                    </div>
                    {hasMultiple ? (
                      <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                        <button
                          type="button"
                          title="Edit this service and its options"
                          onClick={() => handleEditClick(group.variations.find((v) => v.variation && v.variation !== "Standard") || single)}
                          className="p-3 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 border border-transparent hover:border-indigo-100 rounded-xl transition-all shadow-sm"
                        >
                          <Edit size={16} />
                        </button>
                        <button
                          type="button"
                          title="Delete this service with all its options"
                          onClick={() => void handleDeleteGroup(group)}
                          className="p-3 text-slate-400 hover:text-rose-600 hover:bg-rose-50 border border-transparent hover:border-rose-100 rounded-xl transition-all shadow-sm"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                        <button
                          onClick={() => handleEditClick(single)}
                          className="p-3 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 border border-transparent hover:border-indigo-100 rounded-xl transition-all shadow-sm"
                        >
                          <Edit size={16} />
                        </button>
                        <button
                          onClick={() => void handleDeleteVariation(single)}
                          className="p-3 text-slate-400 hover:text-rose-600 hover:bg-rose-50 border border-transparent hover:border-rose-100 rounded-xl transition-all shadow-sm"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {hasMultiple && isExpanded && (
                  <div className="border-t border-slate-100 divide-y divide-slate-50 bg-slate-50/40">
                    {group.variations.map((v) => (
                      <div key={v.id} className="flex items-center justify-between px-4 py-3 pl-[90px] rtl:pl-4 rtl:pr-[90px]">
                        <div className="flex items-center gap-2 text-sm font-black text-slate-700">
                          {v.image ? <img src={resolveProductImage(v)} alt="" className="h-8 w-8 shrink-0 rounded-lg object-cover ring-1 ring-slate-200" /> : null}
                          {v.variation && v.variation !== "Standard" ? v.variation : t("productManagement.directory.standardVariation")}
                        </div>
                        <div className="flex items-center gap-5">
                          <div className="text-sm font-black text-slate-900">{cs()}{v.price}</div>
                          <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest w-24 text-right rtl:text-left">
                            {v.stock > 0 ? t("productManagement.directory.inStock", { count: v.stock }) : t("common.unlimited")}
                          </div>
                          <div className="flex items-center gap-1">
                            <button
                              onClick={() => handleEditClick(v)}
                              className="p-2 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors"
                            >
                              <Edit size={14} />
                            </button>
                            <button
                              onClick={() => void handleDeleteVariation(v)}
                              className="p-2 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors"
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          }) : null}
        </div>
      </div>
    </div>
  );
}

type OptionRow = { name: string; price: string; image: string };

// "This service has options" - e.g. a Crown with one option per tooth.
// New service: fill the option rows, Publish creates one entry per option.
// Editing: lists its options and adds new ones straight away (edit or
// delete an option from the directory list below).
function ServiceOptionsPanel({
  editing, serviceName, existing, hasOptions, setHasOptions, options, setOptions, busy, t, onAddToExisting, onUpdateOption, onDeleteOption,
}: {
  editing: boolean;
  serviceName: string;
  existing: Product[];
  hasOptions: boolean;
  setHasOptions: (value: boolean) => void;
  options: OptionRow[];
  setOptions: (value: OptionRow[]) => void;
  busy: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onAddToExisting: (option: OptionRow) => Promise<boolean>;
  onUpdateOption: (product: Product, row: OptionRow) => Promise<boolean>;
  onDeleteOption: (product: Product) => Promise<void>;
}) {
  const [draft, setDraft] = useState<OptionRow>({ name: "", price: "", image: "" });
  const fileRefs = useRef<Record<number, HTMLInputElement | null>>({});
  const draftFileRef = useRef<HTMLInputElement | null>(null);

  async function pickImage(file: File | null, apply: (dataUrl: string) => void) {
    if (!file) return;
    try {
      apply(await resizeImageToDataUrl(file, t));
    } catch {
      // unreadable picture - ignore
    }
  }

  const inputCls = "w-full rounded-xl border-none ring-1 ring-slate-200 bg-white px-3 py-2.5 text-sm font-bold outline-none focus:ring-2 focus:ring-indigo-500";

  if (editing) {
    const real = existing.filter((p) => p.variation && p.variation !== "Standard");
    return (
      <div className="mt-6 rounded-2xl border border-indigo-100 bg-indigo-50/40 p-4">
        <p className="text-[11px] font-black uppercase tracking-widest text-indigo-700">Options of {serviceName || "this service"}</p>
        <p className="mb-3 text-[11px] font-bold text-slate-500">Patients and POS tick one or more options - each is its own bill line. Once a service has options, its plain "Standard" entry and price are not offered any more. Change an option here and press Save, or delete it; add more options at the bottom.</p>
        {real.length ? (
          <div className="mb-3 space-y-2">
            {real.map((p) => (
              <OptionEditRow key={String(p.id)} product={p} t={t} inputCls={inputCls} onSave={(row) => onUpdateOption(p, row)} onDelete={() => onDeleteOption(p)} />
            ))}
          </div>
        ) : null}
        {existing.length > 1 && !real.length ? (
          <div className="mb-3 flex flex-wrap gap-2">
            {existing.map((p) => (
              <span key={String(p.id)} className={`rounded-full px-3 py-1 text-xs font-black ring-1 ${real.length && (!p.variation || p.variation === "Standard") ? "bg-slate-100 text-slate-400 line-through ring-slate-200" : "bg-white text-slate-700 ring-slate-200"}`}>
                {p.variation || "Standard"} · {currencyCode()} {p.price}
              </span>
            ))}
          </div>
        ) : null}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_120px_auto_auto]">
          <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="Option name, e.g. Upper tooth 1" className={inputCls} />
          <input type="number" value={draft.price} onChange={(e) => setDraft({ ...draft, price: e.target.value })} placeholder="Price" className={inputCls} />
          <button type="button" onClick={() => draftFileRef.current?.click()} className="flex items-center justify-center gap-1.5 rounded-xl bg-white px-3 py-2 text-xs font-black text-indigo-700 ring-1 ring-indigo-200">
            {draft.image ? <img src={draft.image} alt="" className="h-6 w-6 rounded object-cover" /> : <Upload size={13} />} Photo
          </button>
          <input ref={draftFileRef} type="file" accept="image/*" className="hidden" onChange={(e) => void pickImage(e.target.files?.[0] ?? null, (img) => setDraft((d) => ({ ...d, image: img })))} />
          <button
            type="button"
            disabled={busy || !draft.name.trim() || !draft.price || existing.some((p) => (p.variation || "").toLowerCase() === draft.name.trim().toLowerCase())}
            onClick={async () => {
              if (await onAddToExisting({ ...draft, name: draft.name.trim() })) setDraft({ name: "", price: "", image: "" });
            }}
            className="flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-black text-white disabled:opacity-50"
          >
            <Plus size={13} /> {busy ? "Adding..." : "Add option"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mt-6 rounded-2xl border border-indigo-100 bg-indigo-50/40 p-4">
      <label className="flex cursor-pointer items-center gap-3">
        <input type="checkbox" checked={hasOptions} onChange={(e) => setHasOptions(e.target.checked)} className="h-4 w-4" />
        <span className="text-sm font-black text-slate-800">This service has options (e.g. which tooth)</span>
      </label>
      <p className="ml-7 text-[11px] font-bold text-slate-500">Each option has its own name, price and photo. Patients and POS tick one or more; each ticked option is added to the bill. The main Price above is not used.</p>
      {hasOptions ? (
        <div className="mt-3 space-y-2">
          {options.map((row, index) => (
            <div key={index} className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_120px_auto_auto]">
              <input value={row.name} onChange={(e) => setOptions(options.map((r, i) => (i === index ? { ...r, name: e.target.value } : r)))} placeholder={`Option ${index + 1}, e.g. Upper tooth ${index + 1}`} className={inputCls} />
              <input type="number" value={row.price} onChange={(e) => setOptions(options.map((r, i) => (i === index ? { ...r, price: e.target.value } : r)))} placeholder="Price" className={inputCls} />
              <button type="button" onClick={() => fileRefs.current[index]?.click()} className="flex items-center justify-center gap-1.5 rounded-xl bg-white px-3 py-2 text-xs font-black text-indigo-700 ring-1 ring-indigo-200">
                {row.image ? <img src={row.image} alt="" className="h-6 w-6 rounded object-cover" /> : <Upload size={13} />} Photo
              </button>
              <input
                ref={(el) => { fileRefs.current[index] = el; }}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => void pickImage(e.target.files?.[0] ?? null, (img) => setOptions(options.map((r, i) => (i === index ? { ...r, image: img } : r))))}
              />
              <button type="button" disabled={options.length === 1} onClick={() => setOptions(options.filter((_, i) => i !== index))} className="flex items-center justify-center rounded-xl bg-rose-50 px-3 py-2 text-rose-600 disabled:opacity-40">
                <X size={14} />
              </button>
            </div>
          ))}
          <button type="button" onClick={() => setOptions([...options, { name: "", price: "", image: "" }])} className="flex items-center gap-1.5 rounded-xl bg-white px-4 py-2 text-xs font-black text-indigo-700 ring-1 ring-indigo-200">
            <Plus size={13} /> Add another option
          </button>
        </div>
      ) : null}
    </div>
  );
}

// One existing option, editable in place: name, price, photo -> Save, or Delete.
function OptionEditRow({ product, t, inputCls, onSave, onDelete }: {
  product: Product;
  t: (key: string, vars?: Record<string, string | number>) => string;
  inputCls: string;
  onSave: (row: OptionRow) => Promise<boolean>;
  onDelete: () => Promise<void>;
}) {
  const [row, setRow] = useState<OptionRow>({ name: product.variation || "", price: String(product.price ?? ""), image: product.image || "" });
  const [saving, setSaving] = useState(false);
  const [photoNote, setPhotoNote] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);
  const changed = row.name.trim() !== (product.variation || "") || Number(row.price) !== Number(product.price) || row.image !== (product.image || "");
  return (
    <div className="rounded-xl bg-white p-2 ring-1 ring-slate-100">
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_110px_auto_auto_auto]">
      <input value={row.name} onChange={(e) => setRow({ ...row, name: e.target.value })} className={inputCls} />
      <input type="number" value={row.price} onChange={(e) => setRow({ ...row, price: e.target.value })} className={inputCls} />
      <button type="button" onClick={() => fileRef.current?.click()} className="flex items-center justify-center gap-1.5 rounded-xl bg-white px-3 py-2 text-xs font-black text-indigo-700 ring-1 ring-indigo-200">
        {row.image ? <img src={resolveProductImage({ image: row.image, name: product.name, category: product.category })} alt="" className="h-8 w-8 rounded object-cover ring-1 ring-slate-200" /> : <Upload size={13} />} Photo
      </button>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = ""; // the same picture can be picked again
          if (!file) return;
          try {
            setPhotoNote("Saving photo...");
            const img = await resizeImageToDataUrl(file, t);
            const next = { ...row, image: img };
            setRow(next);
            // Save the photo straight away - no separate Save press needed.
            if (next.name.trim() && next.price !== "") {
              setSaving(true);
              const ok = await onSave(next).finally(() => setSaving(false));
              setPhotoNote(ok ? "Photo saved." : "Photo not saved - press Save.");
            } else {
              setPhotoNote("Photo added - press Save.");
            }
          } catch (error) {
            setPhotoNote(error instanceof Error ? `Photo not added: ${error.message}` : "Photo not added - try a JPG or PNG picture.");
          }
        }}
      />
      <button
        type="button"
        disabled={!changed || saving || !row.name.trim() || row.price === ""}
        onClick={async () => {
          setSaving(true);
          try {
            await onSave(row);
          } finally {
            setSaving(false);
          }
        }}
        className="flex items-center justify-center gap-1 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-black text-white disabled:opacity-40"
      >
        <Edit size={12} /> {saving ? "Saving..." : "Save"}
      </button>
      <button type="button" title="Delete this option" onClick={() => void onDelete()} className="flex items-center justify-center rounded-xl bg-rose-50 px-3 py-2 text-rose-600 hover:bg-rose-100">
        <Trash2 size={14} />
      </button>
    </div>
    {photoNote ? <p className={`mt-1 px-1 text-[11px] font-bold ${/not/i.test(photoNote) ? "text-rose-600" : "text-emerald-600"}`}>{photoNote}</p> : null}
    </div>
  );
}
