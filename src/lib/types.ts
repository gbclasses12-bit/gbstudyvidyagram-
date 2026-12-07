export interface BatchItem {
  id: string;
  name: string;
  image?: string;
  price?: string | number | null;
  validity?: string | number | null;
  end_date?: string | number | null;
  is_trending?: string;
  source?: 'shared' | 'catalog';
}

export interface SubjectItem {
  subject_id: string;
  subject_name: string;
  image?: string;
  chapter_count?: number;
}

export interface ChapterItem {
  chapter_id: string;
  chapter_name: string;
  image?: string;
  video_count?: number;
  pdf_count?: number;
}

export interface PdfAttachment {
  pdf_id: string;
  pdf_title: string;
  pdf_url: string;
  date?: string;
}

export interface LectureItem {
  lecture_id: string;
  lecture_title: string;
  image?: string;
  date_time?: string;
  duration?: string | number;
  has_video: boolean;
  video_token?: string;
  video_url?: string;
  video_urls?: string[];
  appx_video_urls?: string[];
  appx_video_candidates?: string[];
  player_url?: string;
  alt_player_url?: string;
  pdfs: PdfAttachment[];
}

export interface VideoResolution {
  status?: boolean;
  video_url?: string;
  video_urls?: string[];
  appx_video_urls?: string[];
  appx_video_candidates?: string[];
  player_url?: string;
  alt_player_url?: string;
  pdfs?: PdfAttachment[];
  expires_at?: number;
}

export interface HistoryItem {
  id: string;
  type: 'lecture' | 'notes-pdf' | 'dpp-pdf';
  title: string;
  batchId: string;
  batchName?: string;
  subjectId: string;
  subjectName?: string;
  chapterId: string;
  chapterName?: string;
  lectureId?: string;
  videoToken?: string;
  thumbnail?: string;
  duration?: string | number;
  pdfUrl?: string;
  pdfId?: string;
  watchedAt: number;
}

export type ThemeMode = 'LIGHT' | 'DARK' | 'SYSTEM';
