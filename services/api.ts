import { POData, POItem, ExportFormat } from '../types';
import { USE_MOCK_API, MOCK_DELAY_MS, SAMPLE_SUPPLIERS, SAMPLE_REQUESTORS } from '../constants';
import * as XLSX from 'xlsx';
import { GoogleGenAI, Type } from "@google/genai";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Helper for exponential backoff retry
const retryWithBackoff = async <T>(
  fn: () => Promise<T>, 
  retries: number = 3, 
  initialDelay: number = 2000
): Promise<T> => {
  let currentDelay = initialDelay;
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (error: any) {
      // Check for 429 (Resource Exhausted) or 503 (Service Unavailable)
      const isRateLimit = 
        error?.status === 429 || 
        error?.code === 429 || 
        (error?.message && (error.message.includes('429') || error.message.toLowerCase().includes('quota') || error.message.toLowerCase().includes('resource_exhausted')));
      
      if (!isRateLimit || i === retries - 1) {
        throw error;
      }

      console.warn(`API Rate limit hit. Retrying in ${currentDelay}ms... (Attempt ${i + 1}/${retries})`);
      await sleep(currentDelay);
      currentDelay *= 2; // Exponential backoff: 2s -> 4s -> 8s
    }
  }
  throw new Error("Max retries exceeded");
};

// Helper to parse date string to Date object safely
const parseDateHelper = (dateStr: string | undefined): Date | null => {
  if (!dateStr) return null;
  // Handle YYYY-MM-DD explicitly to prevent timezone shifts
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d);
  }
  const d = new Date(dateStr);
  return isNaN(d.getTime()) ? null : d;
};

// Helper to format date to DD-MMM-YYYY (e.g., 12-Sep-2025) for text/display
const formatDate = (dateStr: string | undefined): string => {
  try {
    const date = parseDateHelper(dateStr);
    if (!date) return dateStr || "-";
    
    const day = date.getDate();
    const month = date.toLocaleString('en-US', { month: 'short' }); 
    const year = date.getFullYear();
    
    return `${day}-${month}-${year}`;
  } catch (e) {
    return dateStr || "-";
  }
};

// Helper to calculate difference in days between two dates
// Formula: EndDate - StartDate
const getDaysDiff = (startStr: string | undefined, endStr: string | undefined): string => {
  try {
    if (!startStr || !endStr) return "-";
    const d1 = new Date(startStr);
    const d2 = new Date(endStr);
    
    if (isNaN(d1.getTime()) || isNaN(d2.getTime())) return "-";
    
    // Normalize to UTC midnight to strictly compare calendar dates, ignoring time/timezone variances
    const utc1 = Date.UTC(d1.getFullYear(), d1.getMonth(), d1.getDate());
    const utc2 = Date.UTC(d2.getFullYear(), d2.getMonth(), d2.getDate());
    
    // Difference in milliseconds
    const diffTime = utc2 - utc1;
    // Convert to days
    const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
    
    return diffDays.toString();
  } catch (e) {
    return "-";
  }
};

const fileToGenerativePart = async (file: File) => {
  const base64EncodedDataPromise = new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result as string;
      resolve(result.split(',')[1]);
    };
    reader.readAsDataURL(file);
  });
  
  return {
    inlineData: {
      data: await base64EncodedDataPromise,
      mimeType: file.type,
    },
  };
};

const generateMockPOData = (fileName: string): POData => {
  const itemCount = Math.floor(Math.random() * 3) + 1;
  const items: POItem[] = Array.from({ length: itemCount }).map((_, i) => ({
    id: Math.random().toString(36).substr(2, 9),
    description: `1. Item Description ${i + 1}\nAdditional details line 1\nAdditional details line 2`,
    quantity: Math.floor(Math.random() * 20) + 1,
    rate: parseFloat((Math.random() * 100).toFixed(2)),
    amount: 0 
  }));

  items.forEach(item => {
    item.amount = parseFloat((item.quantity * item.rate).toFixed(2));
  });

  const subtotal = items.reduce((sum, item) => sum + item.amount, 0);
  const tax = parseFloat((subtotal * 0.1).toFixed(2));
  const total = subtotal + tax;
  
  const today = new Date();
  
  return {
    id: Math.random().toString(36).substr(2, 9),
    fileName,
    po_number: `PO-2024-${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`,
    supplier_name: SAMPLE_SUPPLIERS[Math.floor(Math.random() * SAMPLE_SUPPLIERS.length)],
    date: today.toISOString().split('T')[0],
    items,
    tax,
    total: parseFloat(total.toFixed(2)),
    status: 'completed',
    category: "IT",
    requestor_name: SAMPLE_REQUESTORS[Math.floor(Math.random() * SAMPLE_REQUESTORS.length)],
    pr_number: `PR-${Math.floor(Math.random() * 10000)}`,
    pr_date: today.toISOString().split('T')[0],
    description: `Supply of ${items[0].description}`,
    
    // Mock new fields
    delivery_date_agreed: new Date(today.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
    actual_delivery_date: '',
    agreed_vs_actual: '',
    remarks: 'Urgent Delivery',
    no_of_days_remarks: '30 Days',
    no_of_days_delay: '',
    negotiation_remarks: 'Standard Rates'
  };
};

export const api = {
  uploadAndExtract: async (file: File): Promise<POData> => {
    if (USE_MOCK_API) {
      await sleep(MOCK_DELAY_MS);
      return generateMockPOData(file.name);
    }

    try {
      if (!import.meta.env.VITE_GEMINI_API_KEY) {
        console.warn("API_KEY not found. Falling back to mock data.");
        await sleep(1000);
        return generateMockPOData(file.name);
      }

      const ai = new GoogleGenAI({ apiKey: import.meta.env.VITE_GEMINI_API_KEY });

      const imagePart = await fileToGenerativePart(file);

      const prompt = `
        You are an advanced AI specialized in OCR and Document Understanding for Purchase Orders (POs).
        Your task is to extract structured data from the provided PO image with 100% precision.
        
        **STRICT EXTRACTION RULES:**
        
        1. **PO Number**: Look for labels like "PO No", "Order #", "Purchase Order Number". Location: Usually Top-Right.
        2. **Supplier Name (Vendor)**:
           - Look for labels: "Vendor", "Supplier", "To:", "Pay To", "Seller".
           - It is usually distinct from the "Bill To" or "Ship To" addresses (which are the buyer).
           - If no label, identify the entity providing the goods.
        3. **Requestor Name**:
           - Look for labels: "Requestor", "Requested By", "Contact Person", "Buyer", "Attention", "Attn", "Prepared By".
           - **Fallback**: If no explicit label exists, look for a name in the bottom signature block or near the "Ship To" address.
           - Return an empty string ONLY if absolutely no person's name can be found on the document.
        4. **Category**:
           - Look for labels: "Category", "Department", "Cost Center", "Project", "Class".
           - **INFERENCE RULE**: If "Category" is not explicitly labeled, you MUST INFER it based on the Line Items.
             - E.g., Laptop/Mouse -> "IT Hardware"
             - E.g., Pens/Paper -> "Stationery"
             - E.g., Cleaning Services -> "Services"
             - E.g., Valves/Pipes -> "Mechanical"
           - Do NOT return null. Default to "General" if inference is ambiguous.
        5. **PR Number**:
           - Look for labels: "PR No", "Requisition #", "Ref No", "Quote Ref", "RFQ #".
        6. **Dates**:
           - **PO Date**: The main date of the order.
           - **PR Date**: Date of the Requisition/Quote (if available).
           - **Delivery Date**: Look for "Delivery Date", "Due Date", "Ship By", "Expected Date".
        7. **Line Items** (Table Extraction):
           - Extract ALL rows.
           - **Merging Rule**: If a single item's description spans multiple text lines, MERGE them into one string (preserve \n). 
           - Do not split a single physical item into multiple JSON items.
           - Ensure 'amount' and 'rate' are numbers.
        8. **Financials**:
           - **Tax**: Look for "Tax", "VAT", "GST". If 0, return 0.
           - **Total**: Grand Total.
        9. **Remarks & Terms**:
           - **Remarks**: Look for "Notes", "Instructions", "Remarks", "Special Instructions".
           - **Payment Terms**: Look for "Payment Terms" (e.g., "Net 30", "Immediate"). Map to 'no_of_days_remarks'.
           - **Negotiation**: Any text mentioning "Discount", "Savings", or "Negotiated".
        
        **OUTPUT REQUIREMENT**:
        - Return strictly valid JSON.
        - Ensure NO fields are null if data exists in the image.
      `;

      // Use retry mechanism for the API call
      const generateContentWithRetry = async () => {
        return await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: {
            parts: [imagePart, { text: prompt }]
          },
          config: {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                po_number: { type: Type.STRING },
                supplier_name: { type: Type.STRING },
                date: { type: Type.STRING },
                tax: { type: Type.NUMBER },
                total: { type: Type.NUMBER },
                items: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      description: { type: Type.STRING },
                      quantity: { type: Type.NUMBER },
                      rate: { type: Type.NUMBER },
                      amount: { type: Type.NUMBER },
                    }
                  }
                },
                category: { type: Type.STRING },
                requestor_name: { type: Type.STRING },
                pr_number: { type: Type.STRING },
                pr_date: { type: Type.STRING },
                description: { type: Type.STRING },
                delivery_date_agreed: { type: Type.STRING },
                actual_delivery_date: { type: Type.STRING },
                agreed_vs_actual: { type: Type.STRING },
                remarks: { type: Type.STRING },
                no_of_days_remarks: { type: Type.STRING },
                no_of_days_delay: { type: Type.STRING },
                negotiation_remarks: { type: Type.STRING }
              }
            }
          }
        });
      };

      const response = await retryWithBackoff(generateContentWithRetry);

      let jsonText = response.text;
      if (!jsonText) throw new Error("No data returned");
      
      jsonText = jsonText.replace(/^```json\s*/, "").replace(/^```\s*/, "").replace(/\s*```$/, "");
      
      const result = JSON.parse(jsonText);

      return {
        id: Math.random().toString(36).substr(2, 9),
        fileName: file.name,
        po_number: result.po_number || "N/A",
        supplier_name: result.supplier_name || "Unknown",
        date: result.date || "",
        
        // LOGIC: Map extracted items.
        items: result.items?.flatMap((item: any, idx: number) => {
            const fullDesc = item.description || "";
            // Regex split for multiple items in one block
            const splitDescriptions = fullDesc.split(/\n(?=\d+\.\s)/);

            if (splitDescriptions.length > 1) {
                return splitDescriptions.map((descPart: string, subIdx: number) => ({
                    id: `${idx}-${subIdx}`,
                    description: descPart.trim(),
                    quantity: Number(item.quantity) || 0,
                    rate: Number(item.rate) || 0,
                    amount: Number(item.amount) || 0
                }));
            }
            
            return [{
                id: `${idx}`,
                description: fullDesc,
                quantity: Number(item.quantity) || 0,
                rate: Number(item.rate) || 0,
                amount: Number(item.amount) || 0
            }];
        }) || [],
        
        tax: Number(result.tax) || 0,
        total: Number(result.total) || 0,
        status: 'completed',
        category: result.category || "General", // Default if model returns empty
        requestor_name: result.requestor_name || "",
        pr_number: result.pr_number || "",
        pr_date: result.pr_date || "",
        description: result.description || "Purchase Order",
        
        delivery_date_agreed: result.delivery_date_agreed || "",
        actual_delivery_date: result.actual_delivery_date || "",
        agreed_vs_actual: result.agreed_vs_actual || "",
        remarks: result.remarks || "",
        no_of_days_remarks: result.no_of_days_remarks || "",
        no_of_days_delay: result.no_of_days_delay || "",
        negotiation_remarks: result.negotiation_remarks || ""
      };

    } catch (error: any) {
      console.error("Extraction Error:", error);
      
      let errorMsg = 'Failed to extract data.';
      if (error?.status === 429 || (error?.message && (error.message.includes('429') || error.message.toLowerCase().includes('quota')))) {
        errorMsg = 'API Quota Exceeded. Please try again later.';
      }

      return {
        id: Math.random().toString(36),
        fileName: file.name,
        po_number: 'Error',
        supplier_name: 'Error',
        date: '',
        items: [],
        tax: 0,
        total: 0,
        status: 'error',
        errorMessage: errorMsg,
        category: '',
        requestor_name: '',
        pr_number: '',
        pr_date: '',
        description: ''
      };
    }
  },

  generateExport: async (data: POData[], templateType: 'default' | 'custom', format: ExportFormat | 'docx' | 'jpeg' | 'jpg', customTemplate?: File): Promise<Blob> => {
    await sleep(500); 

    const flattenedRows: any[] = [];
    let slNoCounter = 1;
    const isExcel = format === 'xlsx';

    data.forEach(po => {
      const currentSlNo = slNoCounter++; 

      // --- CALCULATIONS ---
      const daysPrToPo = getDaysDiff(po.pr_date, po.date);
      // daysPoToDelivery removed/ignored as per requirement to be "-"

      // --- DATE PROCESSING ---
      // If XLSX, return real Date object (or empty string/dash).
      // If other format, return formatted string "DD-MMM-YYYY".
      const processDate = (val: string | undefined): Date | string => {
        if (isExcel) {
            const d = parseDateHelper(val);
            return d || (val || "-"); // Return Date object if valid, else original/dash
        }
        return formatDate(val);
      };

      // --- ROW 1 METADATA (PO Level Fields) ---
      // Mandatory hardcoding of specific fields to "-" as requested
      const fullMetaData = {
        slNo: currentSlNo,
        category: "-", 
        requestor: po.requestor_name || "",
        prNumber: po.pr_number || "",
        prDate: processDate(po.pr_date),
        poNumber: po.po_number || "",
        poDate: processDate(po.date),
        vendorName: po.supplier_name || "",
        tax: po.tax || 0,
        grandTotal: po.total || 0, 
        status: po.status || "",
        deliveryDateAgreed: "-",
        actualDeliveryDate: "-",
        agreedVsActual: "-", 
        remarks: "-", 
        daysPrToPo: daysPrToPo,
        remarksPrToPo: "-",
        daysPoToDelivery: "-", 
        remarksPoToDelivery: "-", 
        negotiationSavings: "-",
        remarksNegotiation: "-" 
      };
      
      const emptyMetaData = {
        slNo: "",
        category: "",
        requestor: "",
        prNumber: "",
        prDate: "",
        poNumber: "",
        poDate: "",
        vendorName: "",
        tax: "",
        grandTotal: "",
        status: "",
        deliveryDateAgreed: "",
        actualDeliveryDate: "",
        agreedVsActual: "",
        remarks: "",
        daysPrToPo: "",
        remarksPrToPo: "",
        daysPoToDelivery: "",
        remarksPoToDelivery: "",
        negotiationSavings: "",
        remarksNegotiation: ""
      };

      if (po.items && po.items.length > 0) {
        po.items.forEach((item, index) => {
          const isFirstRow = index === 0;
          const meta = isFirstRow ? fullMetaData : emptyMetaData;
          
          flattenedRows.push({
            ...meta,
            description: item.description || "",
            qty: item.quantity || 0,
            unitRate: item.rate || 0
          });
        });
      } else {
         flattenedRows.push({
            ...fullMetaData,
            description: po.description || "Purchase Order",
            qty: 0,
            unitRate: 0
         });
      }
    });

    const headers = [
      "Sl No", 
      "Category", 
      "Requestor Name", 
      "PR Number", 
      "PR Date", 
      "Purchase Order No", 
      "PO Date", 
      "Vendor Name", 
      "Description", 
      "Qty", 
      "Unit Rate", 
      "Tax", 
      "Grand Total", 
      "Status", 
      "Delivery Date agreed as per PO", 
      "Actual Delivery Date", 
      "Agreed vs Actual Delivery Date", 
      "Remarks", 
      "No of days from PR to PO", 
      "Remarks", 
      "No of Days from PO to Delivery", 
      "Remarks", 
      "Negotiation Savings", 
      "Remarks"
    ];

    const mapRowToArray = (r: any) => [
      r.slNo,
      r.category,
      r.requestor,
      r.prNumber,
      r.prDate,
      r.poNumber,
      r.poDate,
      r.vendorName,
      r.description,
      r.qty,
      r.unitRate,
      r.tax,
      r.grandTotal,
      r.status,
      r.deliveryDateAgreed,
      r.actualDeliveryDate,
      r.agreedVsActual,
      r.remarks,
      r.daysPrToPo,
      r.remarksPrToPo,
      r.daysPoToDelivery,
      r.remarksPoToDelivery,
      r.negotiationSavings,
      r.remarksNegotiation
    ];

    if (format === 'csv') {
       const headerString = headers.join(",");
       const rowStrings = flattenedRows.map(r => 
         mapRowToArray(r).map(val => `"${val}"`).join(",")
       );
       return new Blob([headerString + "\n" + rowStrings.join("\n")], { type: 'text/csv' });
    }

    if (format === 'json') {
      return new Blob([JSON.stringify(flattenedRows, null, 2)], { type: 'application/json' });
    }

    if (format === 'docx') {
      const htmlContent = `
        <html xmlns:o='urn:schemas-microsoft-com:office:office' xmlns:w='urn:schemas-microsoft-com:office:word' xmlns='http://www.w3.org/TR/REC-html40'>
        <head><meta charset='utf-8'><title>PO Export</title></head><body>
        <h1>Purchase Order Tracker</h1>
        <table border="1" style="border-collapse: collapse; width: 100%; font-family: Arial; font-size: 8pt;">
          <thead>
            <tr style="background-color: #f0f0f0;">
              ${headers.map(h => `<th>${h}</th>`).join('')}
            </tr>
          </thead>
          <tbody>
            ${flattenedRows.map(r => `
              <tr>
                ${mapRowToArray(r).map(val => `<td>${val}</td>`).join('')}
              </tr>`).join('')}
          </tbody>
        </table></body></html>`;
       return new Blob([htmlContent], { type: 'application/msword' });
    }

    if (format === 'pdf') {
       const content = flattenedRows.map(r => 
         `${r.slNo ? '#' + r.slNo : ''} | PO: ${r.poNumber} | Vendor: ${r.vendorName}\nItem: ${r.description} | Qty: ${r.qty} | Rate: ${r.unitRate}\nGrand Total: ${r.grandTotal} | Status: ${r.status}\n-----------------------------------`
       ).join('\n');
       return new Blob([content], { type: 'text/plain' });
    }
    
    if (format === 'jpeg' || format === 'jpg') {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error("Canvas context not supported");

        const lineHeight = 20;
        const width = 1800;
        const height = (flattenedRows.length + 5) * lineHeight;
        
        canvas.width = width;
        canvas.height = height;
        
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        
        ctx.fillStyle = '#000000';
        ctx.font = '12px monospace';
        
        let y = 30;
        ctx.fillText("PO TRACKER EXPORT", 20, y);
        y += 30;
        
        const imgHeaders = "Sl | PO No      | Vendor          | Description                    | Qty | Rate  | Total  | Delivery";
        ctx.fillText(imgHeaders, 20, y);
        y += 10;
        ctx.fillText("-".repeat(200), 20, y);
        y += 20;

        flattenedRows.forEach(row => {
            const sl = row.slNo ? row.slNo.toString() : "";
            // Dates will be strings here because isExcel is false
            const line = `${sl.padEnd(3)}| ${row.poNumber.padEnd(11)}| ${row.vendorName.slice(0,15).padEnd(16)}| ${row.description.slice(0,30).padEnd(31)}| ${row.qty.toString().padEnd(4)}| ${row.unitRate.toString().padEnd(6)}| ${row.grandTotal.toString().padEnd(7)}| ${row.deliveryDateAgreed}`;
            ctx.fillText(line, 20, y);
            y += lineHeight;
        });

        return new Promise((resolve) => {
            canvas.toBlob((blob) => {
                resolve(blob || new Blob([]));
            }, 'image/jpeg', 0.9);
        });
    }

    // EXCEL EXPORT
    let workbook: XLSX.WorkBook;
    let worksheet: XLSX.WorkSheet;

    const xlsxRows = flattenedRows.map(mapRowToArray);

    if (templateType === 'custom' && customTemplate) {
      const arrayBuffer = await customTemplate.arrayBuffer();
      workbook = XLSX.read(arrayBuffer);
      const sheetName = workbook.SheetNames[0];
      worksheet = workbook.Sheets[sheetName];
      XLSX.utils.sheet_add_aoa(worksheet, xlsxRows, { origin: "A3", dateNF: "dd-mmm-yyyy" });
    } else {
      workbook = XLSX.utils.book_new();
      
      worksheet = XLSX.utils.aoa_to_sheet([headers]);
      XLSX.utils.sheet_add_aoa(worksheet, xlsxRows, { origin: "A2", dateNF: "dd-mmm-yyyy" });
      
      // Approximate column widths for the 24 columns
      worksheet['!cols'] = [
        { wch: 5 },  // Sl No
        { wch: 10 }, // Category
        { wch: 15 }, // Requestor
        { wch: 12 }, // PR Num
        { wch: 12 }, // PR Date (Wider)
        { wch: 15 }, // PO Num
        { wch: 12 }, // PO Date (Wider)
        { wch: 20 }, // Vendor
        { wch: 30 }, // Desc
        { wch: 6 },  // Qty
        { wch: 8 },  // Rate
        { wch: 8 },  // Tax
        { wch: 12 }, // Grand Total
        { wch: 10 }, // Status
        { wch: 15 }, // Del Date Agreed
        { wch: 15 }, // Actual Del Date
        { wch: 15 }, // Agreed vs Actual
        { wch: 20 }, // Remarks
        { wch: 12 }, // Days PR to PO
        { wch: 15 }, // Remarks
        { wch: 12 }, // Days PO to Del
        { wch: 20 }, // Remarks
        { wch: 15 }, // Neg Savings
        { wch: 20 }  // Remarks
      ];
      
      XLSX.utils.book_append_sheet(workbook, worksheet, "PO Tracker");
    }

    const excelBuffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
    return new Blob([excelBuffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }
};