/* eslint-disable */
/**
 * This file was automatically generated from shared/schemas/file-context.schema.json.
 * DO NOT EDIT — run `pnpm --filter @req2ado/shared-ts generate` instead.
 */

/**
 * What a SURVEY job's AI is told about the whole file, and what the job page shows. Built by ingestion/app/leveling/file_context.py and stored in Job.fileContext. `text` and `scoringText` are exactly what is sent to the model; the other fields are what they were written from. Context only, never a source of values.
 */
export interface FileContext {
  version: 1;
  aiStatus: 'not_run' | 'complete' | 'unavailable';
  format: string;
  headerLanguage: 'en' | 'he' | 'mixed' | null;
  contentLanguage: 'en' | 'he' | 'mixed' | null;
  /**
   * @maxItems 20
   */
  sheets:
    | []
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ]
    | [
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        },
        {
          name: string | null;
          rows: number;
          /**
           * @maxItems 30
           */
          columns: {
            header: string;
            role: 'id' | 'title' | 'text' | 'section' | 'group' | 'unused';
            readBy: 'code' | 'ai';
            example: string | null;
          }[];
          /**
           * @maxItems 60
           */
          sections: {
            number: string | null;
            name: string | null;
            nameOrigin: 'file' | 'ai' | null;
            /**
             * Rows directly under this section, not under its subsections.
             */
            rows: number;
          }[];
          idPattern: string | null;
        }
      ];
  /**
   * @maxItems 40
   */
  terms: {
    term: string;
    definition: string | null;
    origin: 'file' | 'ai';
  }[];
  /**
   * @maxItems 30
   */
  standards: string[];
  /**
   * The uploader's own words about the file.
   */
  notes?: string | null;
  purpose: string | null;
  system: string | null;
  /**
   * @maxItems 8
   */
  themes:
    | []
    | [
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        }
      ]
    | [
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        }
      ]
    | [
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        }
      ]
    | [
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        }
      ]
    | [
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        }
      ]
    | [
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        }
      ]
    | [
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        }
      ]
    | [
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        },
        {
          title: string;
          detail: string;
          /**
           * @maxItems 12
           */
          sections:
            | []
            | [string]
            | [string, string]
            | [string, string, string]
            | [string, string, string, string]
            | [string, string, string, string, string]
            | [string, string, string, string, string, string]
            | [string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string]
            | [string, string, string, string, string, string, string, string, string, string, string, string];
        }
      ];
  text: string;
  scoringText: string;
  hash: string;
}
