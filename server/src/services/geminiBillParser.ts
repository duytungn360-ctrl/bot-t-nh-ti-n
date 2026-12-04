import { GoogleGenAI, Type, type Schema } from "@google/genai";
import sharp from "sharp";
import type { ParsedBillAI, TransferStatus } from "../types.js";
import type { ConfigService } from "./configService.js";

const BILL_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    documentType: {
      type: Type.STRING,
      enum: ["transfer_bill", "bigo_bean_withdraw", "po_usd_transfer", "none"],
      description:
        "Phân loại ảnh: 'transfer_bill' CHỈ KHI là biên lai ĐÃ chuyển khoản ngân hàng/ví điện tử VNĐ có số tiền chuyển; 'bigo_bean_withdraw' nếu là ảnh chụp màn hình đơn rút đậu Bigo Live; 'po_usd_transfer' nếu là ảnh chụp màn hình hoặc ảnh chụp lại màn hình máy tính xác nhận chuyển tiền USD qua PingPong / Payoneer / PO (có dòng 'Payment submitted', 'X,XXX.00 USD', 'will be sent to', 'Recipient's name', 'PingPong Client ID', 'Payment successful! Funds will arrive shortly!'); 'none' nếu là thẻ mã QR nhận tiền (VietQR / Napas 247 / '+ Thêm số tiền' / 'Lưu ảnh'), ảnh STK, hoặc ảnh thường không liên quan.",
    },
    isTransferBill: {
      type: Type.BOOLEAN,
      description:
        "true CHỈ KHI documentType là 'transfer_bill' (biên lai chuyển khoản ngân hàng/ví điện tử VNĐ). false nếu là 'bigo_bean_withdraw', 'po_usd_transfer' hoặc 'none'.",
    },
    transferStatus: {
      type: Type.STRING,
      enum: ["success", "pending", "failed", "unknown"],
      description:
        "Trạng thái giao dịch: 'success' nếu rõ ràng đã chuyển khoản thành công (hoặc PingPong/Payoneer có dấu tích + 'Payment submitted' / 'Payment successful! Funds will arrive shortly!'), 'pending' nếu đang xử lý hoặc mới ở màn hình xem trước/xác nhận chưa bấm chuyển, 'failed' nếu thất bại/từ chối, 'unknown' nếu không rõ (hoặc nếu là đơn rút đậu Bigo).",
    },
    amount: {
      type: Type.INTEGER,
      nullable: true,
      description:
        "Số tiền chuyển khoản VNĐ (chỉ dùng cho transfer_bill, số nguyên dương). Với bigo_bean_withdraw và po_usd_transfer để null.",
    },
    currency: {
      type: Type.STRING,
      description:
        "Đơn vị tiền tệ: 'VND' cho transfer_bill, 'USD' cho bigo_bean_withdraw và po_usd_transfer.",
    },
    bankName: {
      type: Type.STRING,
      nullable: true,
      description:
        "Tên ngân hàng hoặc ví điện tử hiển thị trên giao diện bill (hoặc phần 'Cách thanh toán' trên bill rút đậu Bigo, ví dụ TECHCOMBANK, Vietcombank, MB Bank...).",
    },
    senderName: {
      type: Type.STRING,
      nullable: true,
      description: "Tên người chuyển tiền nếu hiển thị trên ảnh, nếu không thấy thì null.",
    },
    senderAccount: {
      type: Type.STRING,
      nullable: true,
      description: "Số tài khoản người chuyển nếu hiển thị trên ảnh, nếu không thì null.",
    },
    receiverName: {
      type: Type.STRING,
      nullable: true,
      description:
        "Tên người nhận / chủ tài khoản hiển thị trên bill (với bill rút đậu Bigo là tên chủ TK ở mục Cách thanh toán, giữ nguyên như ảnh).",
    },
    receiverAccount: {
      type: Type.STRING,
      nullable: true,
      description: "Số tài khoản hoặc SĐT ví của người nhận nếu hiển thị.",
    },
    receiverBank: {
      type: Type.STRING,
      nullable: true,
      description: "Ngân hàng thụ hưởng của người nhận nếu có ghi trên ảnh.",
    },
    transactionCode: {
      type: Type.STRING,
      nullable: true,
      description:
        "Mã giao dịch / Mã tham chiếu / Số bút toán / FT code (ví dụ FT25333123456, 9876543210). Rất quan trọng để chống trùng lặp.",
    },
    transferTime: {
      type: Type.STRING,
      nullable: true,
      description:
        "Thời gian giao dịch (hoặc 'Thời gian đơn đặt' trên bill rút đậu Bigo, ví dụ '2026-11-28 12:51:22').",
    },
    memo: {
      type: Type.STRING,
      nullable: true,
      description: "Nội dung chuyển khoản / lời nhắn hiển thị trên bill.",
    },
    bigoId: {
      type: Type.STRING,
      nullable: true,
      description:
        "Chỉ dùng khi documentType='bigo_bean_withdraw': Bigo ID ở dòng 'Tài khoản rút tiền' (ví dụ 'BO8386', 'Miu999999999'). Giữ chính xác từng ký tự — đặc biệt đếm thật kỹ các chữ số/chữ cái lặp liên tiếp (VD 9 chữ số 9 liên tiếp phải ghi đúng 9 chữ số 9).",
    },
    beansAmount: {
      type: Type.INTEGER,
      nullable: true,
      description:
        "Chỉ dùng khi documentType='bigo_bean_withdraw': Số đậu rút ở dòng 'Rút toàn bộ số đậu' (ví dụ 4830).",
    },
    usdAmount: {
      type: Type.NUMBER,
      nullable: true,
      description:
        "Dùng khi documentType là 'bigo_bean_withdraw' ('Số tiền phải thanh toán', VD '$ 23.00' -> 23) HOẶC 'po_usd_transfer' (số USD chuyển trên PingPong/Payoneer, VD '6,415.00 USD' -> 6415, '54,674.00 USD' -> 54674, '3,391.00 USD' -> 3391; tuyệt đối không nhầm dấu phẩy hàng nghìn thành dấu thập phân!).",
    },
    bigoResellerName: {
      type: Type.STRING,
      nullable: true,
      description:
        "Chỉ dùng khi documentType='bigo_bean_withdraw': Tên đại lý ở dòng 'Chọn đại lý nạp' (ví dụ 'HỒ LY').",
    },
    bigoOrderStatus: {
      type: Type.STRING,
      enum: ["under_review", "completed", "rejected", "unknown"],
      nullable: true,
      description:
        "Chỉ dùng khi documentType='bigo_bean_withdraw': 'under_review' nếu ghi 'Đơn đặt đang được xem xét' / 'Chờ xem xét' / 'Đang xử lý', 'completed' nếu ghi 'Đã hoàn thành' / 'Hoàn thành' / 'Đã xác nhận' / 'Đã hoàn tất' / 'Đã thanh toán' / 'Thành công' / 'Completed' / 'Confirmed' / 'Paid' / 'Success', 'rejected' nếu đã hủy/từ chối, 'unknown' nếu không rõ.",
    },
    confidence: {
      type: Type.NUMBER,
      description:
        "Độ tự tin tổng thể từ 0.0 đến 1.0 về việc nhận diện đúng loại ảnh và đọc chính xác số tiền/thông tin.",
    },
    reasoning: {
      type: Type.STRING,
      description:
        "Giải thích ngắn gọn bằng tiếng Việt (1-2 câu) lý do nhận diện và lưu ý nếu ảnh mờ, bị cắt hoặc chưa xác nhận.",
    },
  },
  required: [
    "documentType",
    "isTransferBill",
    "transferStatus",
    "currency",
    "confidence",
    "reasoning",
  ],
};

const SYSTEM_PROMPT = `Bạn là chuyên gia OCR tài chính chuyên đọc 3 loại ảnh chụp màn hình:
(A) Biên lai chuyển khoản ngân hàng & ví điện tử VNĐ (VCB Digibank, Techcombank, MB Bank, BIDV, VietinBank, ACB, TPBank, VPBank, Sacombank, VIB, HDBank, SHB, Cake, Timo, MoMo, ZaloPay, Viettel Money...) -> documentType = "transfer_bill", isTransferBill = true.
(B) Ảnh đơn rút đậu Bigo Live gửi cho đại lý nạp tiền (thường có tiêu đề "Đại lý nạp tiền được xác thực bởi Bigo", "Đơn đặt đang được xem xét", "Thời gian đơn đặt", "Tài khoản rút tiền", "Rút toàn bộ số đậu", "Số tiền phải thanh toán: $...", "Chọn đại lý nạp") -> documentType = "bigo_bean_withdraw", isTransferBill = false.
(C) Ảnh xác nhận chuyển tiền USD qua PingPong / Payoneer / PO (thường có dấu tích xanh/trắng, tiêu đề "Payment submitted", số tiền dạng "6,415.00 USD" / "54,674.00 USD" / "3,391.00 USD", "will be sent to", "Recipient's name", "PingPong Client ID" / "PingPong Client I...", "Payment successful! Funds will arrive shortly!", nút "Make another payment") -> documentType = "po_usd_transfer", isTransferBill = false.

Quy tắc BẮT BUỘC:
1. Nếu ảnh KHÔNG phải (A), (B) hay (C) — đặc biệt là thẻ mã QR nhận tiền (có logo VietQR / Napas 247, mã QR vuông kèm STK, nút "+ Thêm số tiền" / "Lưu ảnh" / "Chia sẻ mã QR"), ảnh số tài khoản, ảnh đồ ăn, hóa đơn giấy, ảnh chat thường, meme/selfie -> BẮT BUỘC đặt documentType = "none", isTransferBill = false.
2. Với transfer_bill: phân biệt thật kỹ màn hình "Chuyển khoản thành công" (transferStatus = "success") với màn hình "Xác nhận thông tin trước khi chuyển / Nhập OTP" (transferStatus = "pending"). Đọc chính xác số tiền VNĐ nguyên dương, mã giao dịch, tên & STK người nhận.
3. Với bigo_bean_withdraw: đọc CHÍNH XÁC tuyệt đối Bigo ID ở mục "Tài khoản rút tiền" (bigoId, giữ nguyên chữ hoa/thường và số, ví dụ "BO8386", đặc biệt đếm chính xác số lần lặp của các ký tự giống nhau liên tiếp như "Miu999999999"), số đậu ở "Rút toàn bộ số đậu" (beansAmount, ví dụ 4830), số đô ở "Số tiền phải thanh toán" (usdAmount, ví dụ "$ 23.00" -> 23), "Chọn đại lý nạp" (bigoResellerName, ví dụ "HỒ LY"), và "Thời gian đơn đặt" (transferTime, ví dụ "2026-11-28 12:51:22"). Phân biệt kỹ trạng thái đơn: "Đơn đặt đang được xem xét" / "Đang xử lý" -> bigoOrderStatus = "under_review"; còn "Đã hoàn thành" / "Hoàn thành" / "Đã xác nhận" / "Đã thanh toán" / "Đã hoàn tất" / "Thành công" / "Completed" -> bigoOrderStatus = "completed".
4. Với po_usd_transfer (PingPong / Payoneer USD):
   - Đọc CHÍNH XÁC số USD vào usdAmount (VD "6,415.00 USD" -> 6415, "54,674.00 USD" -> 54674, "3,391.00 USD" -> 3391, "6,415.50 USD" -> 6415.5). Đặt currency = "USD", amount = null.
   - Màn hình có dấu tích + "Payment submitted" hoặc "Payment successful! Funds will arrive shortly!" / "Completed" là ĐÃ CHUYỂN THÀNH CÔNG -> transferStatus = "success".
   - Đặt bankName = "PingPong" (hoặc "Payoneer" theo nền tảng trên ảnh), receiverName = tên ở "Recipient's name", receiverAccount = mã số ở "PingPong Client ID". TUYỆT ĐỐI KHÔNG đặt "PingPong Client ID" vào transactionCode (chỉ điền transactionCode nếu có mã giao dịch riêng của từng lần chuyển, không có thì để null!).
   - Ảnh chụp bằng điện thoại vào màn hình máy tính hiển thị rõ số USD và dòng "Payment submitted" / "Payment successful" là ảnh hợp lệ hoàn toàn — giữ confidence cao (>= 0.90) nếu chữ số đọc rõ ràng!
5. Không bịa thông tin không có trên ảnh — trường nào không thấy trả null.
6. Nếu ảnh mờ, bị cắt mất số tiền hoặc nghi ngờ chỉnh sửa -> giảm confidence xuống dưới 0.72 và nêu rõ trong reasoning.`;

export interface BillParserContextHint {
  groupName?: string;
  memberNames?: string[];
}

const BANK_QR_CARD_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    isBankAccountCard: {
      type: Type.BOOLEAN,
      description:
        "true CHỈ KHI ảnh là thẻ mã QR nhận tiền ngân hàng (VietQR) hoặc ảnh ghi thông tin STK nhận tiền. false nếu là biên lai đã chuyển khoản, đơn rút đậu Bigo, hoặc ảnh thường.",
    },
    bankName: {
      type: Type.STRING,
      nullable: true,
      description: "Tên ngân hàng (VD: MB Bank, Vietcombank, Techcombank, BIDV, ACB, TPBank...).",
    },
    accountNumber: {
      type: Type.STRING,
      nullable: true,
      description: "Số tài khoản ngân hàng (chỉ giữ chữ số/ký tự STK chính xác trên ảnh).",
    },
    accountName: {
      type: Type.STRING,
      nullable: true,
      description: "Tên chủ tài khoản in hoa không dấu nếu hiển thị trên thẻ QR.",
    },
    confidence: {
      type: Type.NUMBER,
      description: "Độ tự tin từ 0.0 đến 1.0.",
    },
  },
  required: ["isBankAccountCard", "confidence"],
};

const PO_PAYOUT_TEXT_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    orders: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          bankName: {
            type: Type.STRING,
            description: "Tên hoặc mã ngân hàng Việt Nam (VD: Vietcombank, LPBank, MB Bank, Techcombank, ACB, BIDV, VietinBank...).",
          },
          accountNumber: {
            type: Type.STRING,
            description: "Số tài khoản ngân hàng người nhận (chỉ giữ chữ số, không nhầm với số tiền!).",
          },
          accountName: {
            type: Type.STRING,
            nullable: true,
            description: "Tên chủ tài khoản người nhận nếu có ghi trong tin nhắn.",
          },
          amountVnd: {
            type: Type.INTEGER,
            description: "Số tiền VNĐ nguyên dương cần chuyển (VD: 300tr -> 300000000, 15tr045 -> 15045000, 15,045,000đ -> 15045000).",
          },
        },
        required: ["bankName", "accountNumber", "amountVnd"],
      },
      description: "Danh sách các lệnh chuyển khoản tìm thấy trong tin nhắn. Trả mảng rỗng [] nếu tin nhắn không phải yêu cầu chuyển khoản.",
    },
  },
  required: ["orders"],
};

/**
 * Strict FIFO concurrency limiter so a sudden burst of 20-50 photos queues cleanly in memory
 * instead of firing 50 parallel sharp/Gemini Vision calls and hitting HTTP 429 / RAM spikes.
 */
export class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {
    if (!Number.isFinite(maxConcurrency) || maxConcurrency < 1) {
      throw new Error("AsyncSemaphore maxConcurrency must be >= 1");
    }
  }

  public getActiveCount(): number {
    return this.active;
  }

  public getWaitingCount(): number {
    return this.waiters.length;
  }

  public async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

export function isRetryableGeminiError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || "")).toLowerCase();
  const status =
    typeof err === "object" && err !== null && "status" in err
      ? Number((err as { status?: unknown }).status)
      : NaN;

  // Never retry explicit credential / permission / invalid-key errors
  if (
    status === 401 ||
    status === 403 ||
    msg.includes("api_key_invalid") ||
    msg.includes("api key not valid") ||
    msg.includes("permission_denied") ||
    msg.includes("chưa cấu hình gemini_api_key")
  ) {
    return false;
  }

  if ([408, 429, 500, 502, 503, 504].includes(status)) {
    return true;
  }

  return (
    msg.includes("429") ||
    msg.includes("500") ||
    msg.includes("502") ||
    msg.includes("503") ||
    msg.includes("504") ||
    msg.includes("resource_exhausted") ||
    msg.includes("unavailable") ||
    msg.includes("deadline_exceeded") ||
    msg.includes("overloaded") ||
    msg.includes("rate limit") ||
    msg.includes("too many requests") ||
    msg.includes("quota") ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("econnrefused") ||
    msg.includes("socket") ||
    msg.includes("fetch failed") ||
    msg.includes("network") ||
    msg.includes("không trả về nội dung")
  );
}

async function runWithTimeout<T>(fn: () => Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fn();
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Gemini OCR timeout after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function executeWithRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options?: {
    delaysMs?: number[];
    timeoutMs?: number;
    shouldRetry?: (err: unknown) => boolean;
    jitterMs?: number;
  }
): Promise<T> {
  const delaysMs = options?.delaysMs ?? [0, 1200, 2800, 6000];
  const timeoutMs = options?.timeoutMs ?? 40_000;
  const shouldRetry = options?.shouldRetry ?? isRetryableGeminiError;
  const jitterMs = options?.jitterMs ?? 200;

  let lastErr: unknown;
  for (let i = 0; i < delaysMs.length; i++) {
    const baseDelay = delaysMs[i] ?? 0;
    if (baseDelay > 0) {
      const jitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
      await new Promise((r) => setTimeout(r, baseDelay + jitter));
    }
    try {
      return await runWithTimeout(() => fn(i + 1), timeoutMs);
    } catch (err) {
      lastErr = err;
      const hasMoreAttempts = i < delaysMs.length - 1;
      if (!hasMoreAttempts || !shouldRetry(err)) {
        throw err;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? "OCR retry exhausted"));
}

export class GeminiBillParser {
  // Max 5 parallel Gemini Vision + sharp pipelines -> processes 5-7 photo bursts in ~6-8s with zero 429 bursts
  private readonly ocrSemaphore = new AsyncSemaphore(5);

  constructor(private readonly config: ConfigService) {}

  public async parseTransferBillImage(
    imageBuffer: Buffer,
    contextHint?: BillParserContextHint
  ): Promise<ParsedBillAI> {
    const apiKey = this.config.getGeminiApiKey();
    if (!apiKey) {
      throw new Error(
        "Chưa cấu hình GEMINI_API_KEY. Hãy thêm GEMINI_API_KEY trong file .env hoặc mục Cài đặt trên Web Dashboard."
      );
    }

    return this.ocrSemaphore.run(async () => {
      // Normalize image via sharp to crisp white-backed JPEG (max 1600px) so transparent PNGs,
      // WebP, rotated mobile screenshots all OCR cleanly; fall back to raw buffer if sharp rejects an exotic codec!
      let inlineMime = "image/jpeg";
      let base64Data: string;
      try {
        const normalizedBuffer = await sharp(imageBuffer)
          .rotate()
          .flatten({ background: "#ffffff" })
          .resize({ width: 1600, height: 2200, fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 90 })
          .toBuffer();
        base64Data = normalizedBuffer.toString("base64");
      } catch {
        if (
          imageBuffer.length >= 4 &&
          imageBuffer[0] === 0x89 &&
          imageBuffer[1] === 0x50 &&
          imageBuffer[2] === 0x4e &&
          imageBuffer[3] === 0x47
        ) {
          inlineMime = "image/png";
        } else if (
          imageBuffer.length >= 12 &&
          imageBuffer.subarray(0, 4).toString("ascii") === "RIFF" &&
          imageBuffer.subarray(8, 12).toString("ascii") === "WEBP"
        ) {
          inlineMime = "image/webp";
        } else {
          inlineMime = "image/jpeg";
        }
        base64Data = imageBuffer.toString("base64");
      }

      const ai = new GoogleGenAI({ apiKey });
      const primaryModel = this.config.getGeminiModel();
      const fallbackModel =
        primaryModel.toLowerCase() === "gemini-2.5-flash" ? "gemini-2.0-flash" : "gemini-2.5-flash";

      let userPrompt = "Hãy kiểm tra ảnh này và trích xuất thông tin biên lai chuyển khoản theo đúng JSON schema.";
      if (contextHint?.memberNames && contextHint.memberNames.length > 0) {
        userPrompt += `\nGợi ý ngữ cảnh: ảnh được gửi trong nhóm "${contextHint.groupName ?? "Zalo"}" gồm các thành viên: ${contextHint.memberNames.join(", ")}. (Chỉ dùng để tham khảo chính tả tên nếu chữ mờ, tuyệt đối không bịa thông tin không có trên ảnh.)`;
      }

      const parsed = await executeWithRetry(async (attempt) => {
        const activeModel = attempt >= 3 ? fallbackModel : primaryModel;
        const response = await ai.models.generateContent({
          model: activeModel,
          contents: [
            {
              inlineData: {
                mimeType: inlineMime,
                data: base64Data,
              },
            },
            { text: userPrompt },
          ],
          config: {
            systemInstruction: SYSTEM_PROMPT,
            temperature: 0.1,
            responseMimeType: "application/json",
            responseSchema: BILL_RESPONSE_SCHEMA,
          },
        });

        const rawText = response.text?.trim();
        if (!rawText) {
          throw new Error("Gemini không trả về nội dung phân tích ảnh.");
        }

        return JSON.parse(rawText) as Record<string, unknown>;
      });

      const statusRaw = String(parsed.transferStatus ?? "unknown");
      const transferStatus: TransferStatus =
        statusRaw === "success" ||
        statusRaw === "pending" ||
        statusRaw === "failed" ||
        statusRaw === "unknown"
          ? statusRaw
          : "unknown";

      const amountNum =
        typeof parsed.amount === "number" && Number.isFinite(parsed.amount) && parsed.amount > 0
          ? Math.round(parsed.amount)
          : null;

      const confidenceRaw = Number(parsed.confidence ?? 0);
      const confidence = Number.isFinite(confidenceRaw)
        ? Math.min(1, Math.max(0, Number(confidenceRaw.toFixed(2))))
        : 0;

      const docTypeRaw = String(parsed.documentType ?? "");
      const documentType: "transfer_bill" | "bigo_bean_withdraw" | "po_usd_transfer" | "none" =
        docTypeRaw === "bigo_bean_withdraw"
          ? "bigo_bean_withdraw"
          : docTypeRaw === "po_usd_transfer"
            ? "po_usd_transfer"
            : docTypeRaw === "transfer_bill" || Boolean(parsed.isTransferBill)
              ? "transfer_bill"
              : "none";

      const bigoStatusRaw = String(parsed.bigoOrderStatus ?? "");
      const bigoOrderStatus: "under_review" | "completed" | "rejected" | "unknown" | null =
        bigoStatusRaw === "under_review" ||
        bigoStatusRaw === "completed" ||
        bigoStatusRaw === "rejected" ||
        bigoStatusRaw === "unknown"
          ? bigoStatusRaw
          : null;

      const beansNum =
        typeof parsed.beansAmount === "number" && Number.isFinite(parsed.beansAmount) && parsed.beansAmount > 0
          ? Math.round(parsed.beansAmount)
          : null;
      const usdNum =
        typeof parsed.usdAmount === "number" && Number.isFinite(parsed.usdAmount) && parsed.usdAmount > 0
          ? Number(parsed.usdAmount.toFixed(2))
          : null;

      return {
        documentType,
        isTransferBill: documentType === "transfer_bill",
        transferStatus,
        amount: amountNum,
        currency: String(
          parsed.currency ||
            (documentType === "bigo_bean_withdraw" || documentType === "po_usd_transfer"
              ? "USD"
              : "VND")
        ),
        bankName: parsed.bankName ? String(parsed.bankName).trim() : null,
        senderName: parsed.senderName ? String(parsed.senderName).trim() : null,
        senderAccount: parsed.senderAccount ? String(parsed.senderAccount).trim() : null,
        receiverName: parsed.receiverName ? String(parsed.receiverName).trim() : null,
        receiverAccount: parsed.receiverAccount ? String(parsed.receiverAccount).trim() : null,
        receiverBank: parsed.receiverBank ? String(parsed.receiverBank).trim() : null,
        transactionCode: parsed.transactionCode ? String(parsed.transactionCode).trim() : null,
        transferTime: parsed.transferTime ? String(parsed.transferTime).trim() : null,
        memo: parsed.memo ? String(parsed.memo).trim() : null,
        bigoId: parsed.bigoId ? String(parsed.bigoId).trim() : null,
        beansAmount: beansNum,
        usdAmount: usdNum,
        bigoResellerName: parsed.bigoResellerName ? String(parsed.bigoResellerName).trim() : null,
        bigoOrderStatus,
        confidence,
        reasoning: String(parsed.reasoning || ""),
      };
    });
  }

  /**
   * Fallback OCR for pinned bank QR cards / bank account screenshots when local jsQR cannot decode
   * (e.g., low-res Zalo thumb preview or a screenshot of bank account info without a QR matrix).
   */
  public async extractBankAccountFromQrImage(imageBuffer: Buffer): Promise<{
    isBankAccountCard: boolean;
    bankName: string | null;
    accountNumber: string | null;
    accountName: string | null;
    confidence: number;
  }> {
    const apiKey = this.config.getGeminiApiKey();
    if (!apiKey) {
      return {
        isBankAccountCard: false,
        bankName: null,
        accountNumber: null,
        accountName: null,
        confidence: 0,
      };
    }

    return this.ocrSemaphore.run(async () => {
      const normalizedBuffer = await sharp(imageBuffer)
        .rotate()
        .flatten({ background: "#ffffff" })
        .resize({ width: 1200, height: 1600, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 90 })
        .toBuffer();

      const ai = new GoogleGenAI({ apiKey });
      const model = this.config.getGeminiModel();

      const parsed = await executeWithRetry(async () => {
        const response = await ai.models.generateContent({
          model,
          contents: [
            {
              inlineData: {
                mimeType: "image/jpeg",
                data: normalizedBuffer.toString("base64"),
              },
            },
            {
              text: "Kiểm tra ảnh này có phải thẻ mã QR nhận tiền ngân hàng (VietQR) hoặc ảnh chia sẻ số tài khoản ngân hàng không. Nếu đúng, trích xuất chính xác tên ngân hàng, số tài khoản, tên chủ tài khoản. Tuyệt đối trả isBankAccountCard=false nếu là biên lai đã chuyển tiền hoặc đơn rút đậu Bigo.",
            },
          ],
          config: {
            temperature: 0.1,
            responseMimeType: "application/json",
            responseSchema: BANK_QR_CARD_SCHEMA,
          },
        });
        const rawText = response.text?.trim();
        if (!rawText) throw new Error("Gemini không trả về nội dung đọc thẻ QR.");
        return JSON.parse(rawText) as Record<string, unknown>;
      });

      const confidenceRaw = Number(parsed.confidence ?? 0);
      return {
        isBankAccountCard: Boolean(parsed.isBankAccountCard),
        bankName: parsed.bankName ? String(parsed.bankName).trim() : null,
        accountNumber: parsed.accountNumber
          ? String(parsed.accountNumber).replace(/[\s-]+/g, "").trim()
          : null,
        accountName: parsed.accountName ? String(parsed.accountName).trim() : null,
        confidence: Number.isFinite(confidenceRaw) ? Math.min(1, Math.max(0, confidenceRaw)) : 0,
      };
    });
  }

  /**
   * Lightweight AI fallback for unstructured Vietnamese payout text in PO groups (e.g. "CTV Tùng Nhi Ck")
   * when deterministic regex parsing cannot cleanly separate freeform prose from bank STK + VND amount.
   */
  public async extractPoPayoutOrdersFromText(
    rawText: string
  ): Promise<
    Array<{
      bankName: string;
      accountNumber: string;
      accountName: string | null;
      amountVnd: number;
    }>
  > {
    const apiKey = this.config.getGeminiApiKey();
    if (!apiKey || !rawText.trim()) return [];

    return this.ocrSemaphore.run(async () => {
      const ai = new GoogleGenAI({ apiKey });
      const model = this.config.getGeminiModel();
      const parsed = await executeWithRetry(
        async () => {
          const response = await ai.models.generateContent({
            model,
            contents: [
              {
                text:
                  `Trích xuất danh sách lệnh yêu cầu chuyển khoản ngân hàng VNĐ từ tin nhắn Zalo sau. ` +
                  `CHỈ trích xuất các lệnh có ĐẦY ĐỦ cả ngân hàng, số tài khoản người nhận, và số tiền VNĐ (>= 100000). ` +
                  `Không nhầm số tiền trong ngoặc lặp lại như "(15045000)" thành STK. Nếu không phải yêu cầu chuyển tiền, trả orders = [].\n\nTin nhắn:\n${rawText}`,
              },
            ],
            config: {
              temperature: 0.0,
              responseMimeType: "application/json",
              responseSchema: PO_PAYOUT_TEXT_SCHEMA,
            },
          });
          const text = response.text?.trim();
          if (!text) return { orders: [] };
          return JSON.parse(text) as { orders?: unknown[] };
        },
        { delaysMs: [0, 800], timeoutMs: 12_000 }
      );

      const rawOrders = Array.isArray(parsed.orders) ? parsed.orders : [];
      const out: Array<{
        bankName: string;
        accountNumber: string;
        accountName: string | null;
        amountVnd: number;
      }> = [];
      for (const item of rawOrders) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const bankName = typeof rec.bankName === "string" ? rec.bankName.trim() : "";
        const accountNumber =
          typeof rec.accountNumber === "string" ? rec.accountNumber.replace(/\D/g, "") : "";
        const amountVnd = Math.round(Number(rec.amountVnd ?? 0));
        const accountName =
          typeof rec.accountName === "string" && rec.accountName.trim()
            ? rec.accountName.trim()
            : null;
        if (
          bankName &&
          accountNumber.length >= 6 &&
          accountNumber.length <= 19 &&
          Number.isFinite(amountVnd) &&
          amountVnd >= 100_000 &&
          amountVnd <= 50_000_000_000
        ) {
          out.push({ bankName, accountNumber, accountName, amountVnd });
        }
      }
      return out;
    });
  }
}
