
import { PagesFunction } from '@cloudflare/workers-types';
import { Groq } from 'groq-sdk';

type Env = {
  DB: D1Database;
  GROQ_API_KEY: string;
};

function getRegionalStandard(country: string): string {
  if (
    ['Tanzania', 'Kenya', 'Uganda', 'Rwanda', 'Zambia', 'Malawi'].includes(country)
  ) {
    return 'East African Formal';
  }

  if (['United Kingdom', 'Australia'].includes(country)) {
    return 'UK Professional';
  }

  if (['United States', 'Canada'].includes(country)) {
    return 'North American ATS';
  }

  if (['United Arab Emirates'].includes(country)) {
    return 'Gulf Professional';
  }

  return 'European Corporate';
}

// Safely convert input values into strings.
function safeString(value: unknown, fallback = ''): string {
  if (typeof value !== 'string') {
    return fallback;
  }

  return value.trim() || fallback;
}

// Format applicant address into separate lines.
function formatAddressLines(address: string): string {
  if (!address) return '';

  let cleaned = address.trim();

  cleaned = cleaned.replace(
    /(P\.?[oO]\.?\s*Box\s*\d+)\s+([A-Z])/,
    '$1\n$2'
  );

  return cleaned
    .split(/[,\n]/)
    .map(part => part.trim())
    .filter(Boolean)
    .join('\n');
}

// Format employer information.
function formatCompanyBlock(
  companyName: string,
  companyAddress: string
): string {
  if (!companyAddress) return companyName;

  const address = formatAddressLines(companyAddress);

  return [companyName, address]
    .filter(Boolean)
    .join('\n');
}

// Remove accidental Markdown and template instructions.
function cleanGeneratedBody(text: string): string {
  return text
    .replace(/```(?:text|markdown)?/gi, '')
    .replace(/```/g, '')
    .replace(/\[ANDIKA MWILI WA BARUA HAPA\]/gi, '')
    .replace(/\[WRITE BODY HERE\]/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
}

// Prevent invalid ATS results.
function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  return value
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean)
    .slice(0, 10);
}

// Build ATS result safely.
function normalizeATS(data: any) {
  const score = Number(data?.matchScore);

  return {
    matchScore: Number.isFinite(score)
      ? Math.max(0, Math.min(100, Math.round(score)))
      : 0,

    matchingSkills: normalizeStringArray(data?.matchingSkills),

    missingSkills: normalizeStringArray(data?.missingSkills),

    recommendations: normalizeStringArray(data?.recommendations),

    cvImprovements: normalizeStringArray(data?.cvImprovements),
  };
}

// Generate only the letter body.
// The backend, not AI, controls the final letter template.
async function generateLetterBody(
  groq: Groq,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  maxTokens: number,
  temperature: number
): Promise<string> {
  const result = await groq.chat.completions.create({
    model,
    messages: [
      {
        role: 'system',
        content: systemPrompt,
      },
      {
        role: 'user',
        content: userPrompt,
      },
    ],
    temperature,
    max_tokens: maxTokens,
  });

  const body = cleanGeneratedBody(
    result.choices[0]?.message?.content || ''
  );

  if (!body) {
    throw new Error('AI returned an empty letter body.');
  }

  return body;
}

// Generate the complete application letter using a fixed template.
function buildApplicationLetter(
  isSwahili: boolean,
  fullName: string,
  applicantAddress: string,
  phone: string,
  email: string,
  today: string,
  employerBlock: string,
  jobTitle: string,
  body: string
): string {
  const subject = isSwahili
    ? `YAH: MAOMBI YA NAFASI YA ${jobTitle.toUpperCase()}`
    : `REF: APPLICATION FOR THE POSITION OF ${jobTitle.toUpperCase()}`;

  if (isSwahili) {
    return `<!-- SECTION_APPLICANT -->
${fullName}
${applicantAddress}
${phone}${phone && email ? ' | ' : ''}${email}

<!-- SECTION_DATE -->
${today}

<!-- SECTION_EMPLOYER -->
${employerBlock}

<!-- SECTION_SUBJECT -->
${subject}

<!-- SECTION_BODY -->
${body}

<!-- SECTION_CLOSING -->
Wako mwaminifu,

<!-- SECTION_SIGNATURE -->
${fullName}`;
  }

  return `<!-- SECTION_APPLICANT -->
${fullName}
${applicantAddress}
${phone}${phone && email ? ' | ' : ''}${email}

<!-- SECTION_DATE -->
${today}

<!-- SECTION_EMPLOYER -->
${employerBlock}

<!-- SECTION_SUBJECT -->
${subject}

<!-- SECTION_SALUTATION -->
Dear Hiring Manager,

<!-- SECTION_BODY -->
${body}

<!-- SECTION_CLOSING -->
Yours sincerely,

<!-- SECTION_SIGNATURE -->
${fullName}`;
}

// Build the cover letter using a fixed template.
function buildCoverLetter(
  isSwahili: boolean,
  fullName: string,
  body: string
): string {
  if (isSwahili) {
    return `<!-- SECTION_BODY -->
${body}

<!-- SECTION_CLOSING -->
Wako mwaminifu,

<!-- SECTION_SIGNATURE -->
${fullName}`;
  }

  return `<!-- SECTION_BODY -->
${body}

<!-- SECTION_CLOSING -->
Yours sincerely,

<!-- SECTION_SIGNATURE -->
${fullName}`;
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { GROQ_API_KEY } = context.env;

  try {
    const data: any = await context.request.json();

    if (!GROQ_API_KEY) {
      return new Response(
        JSON.stringify({ error: 'GROQ_API_KEY not set' }),
        {
          status: 500,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
        }
      );
    }

    const groq = new Groq({
      apiKey: GROQ_API_KEY,
    });

    // ─────────────────────────────────────────────
    // 1. COLLECT APPLICANT INFORMATION
    // ─────────────────────────────────────────────

    const fullName = safeString(
      data.personalInfo?.fullName,
      'Candidate'
    );

    const applicantAddress = formatAddressLines(
      safeString(data.personalInfo?.address)
    );

    const phone = safeString(data.personalInfo?.phone);
    const email = safeString(data.personalInfo?.email);

    const companyName = safeString(
      data.jobInfo?.companyName,
      'the organisation'
    );

    const companyAddress = safeString(
      data.jobInfo?.companyAddress
    );

    const employerBlock = formatCompanyBlock(
      companyName,
      companyAddress
    );

    const jobTitle = safeString(
      data.jobInfo?.jobTitle,
      'Available Position'
    );

    const jobDescription = safeString(
      data.jobInfo?.jobDescription
    );

    const education = safeString(
      data.professionalInfo?.highestEducation,
      'Not specified'
    );

    const experience = safeString(
      data.professionalInfo?.yearsOfExperience,
      '0'
    );

    const skills = safeString(
      data.professionalInfo?.keySkills,
      'Not specified'
    );

    const country = safeString(
      data.targetCountry,
      'Tanzania'
    );

    const targetLanguage = safeString(
      data.targetLanguage,
      'English'
    );

    const isSwahili =
      targetLanguage.toLowerCase() === 'swahili';

    // Only claim attachments when the frontend confirms them.
    const attachmentNames: string[] = Array.isArray(data.attachments)
      ? data.attachments
          .map((item: any) =>
            typeof item === 'string'
              ? item.trim()
              : safeString(item?.name)
          )
          .filter(Boolean)
      : [];

    const hasAttachments =
      data.hasAttachments === true ||
      attachmentNames.length > 0;

    const attachmentInformation = hasAttachments
      ? `Confirmed attachments: ${attachmentNames.length
          ? attachmentNames.join(', ')
          : 'Applicant has confirmed that supporting documents are attached.'}`
      : 'No attachments have been confirmed. Do not claim that documents are attached.';

    // Use Tanzania local date instead of relying on Cloudflare server timezone.
    const today = new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'Africa/Dar_es_Salaam',
    }).format(new Date());

    const applicationModel = isSwahili
      ? 'openai/gpt-oss-120b'
      : 'openai/gpt-oss-20b';

    const coverModel = applicationModel;

    // ─────────────────────────────────────────────
    // 2. SWAHILI AND ENGLISH WRITING STANDARDS
    // ─────────────────────────────────────────────

    const applicationSystemPrompt = isSwahili
      ? `Wewe ni mtaalamu wa uandishi wa barua rasmi na za kitaalamu kwa Kiswahili sanifu kinachotumika Tanzania.

Jukumu lako ni kuandika MWILI wa barua ya maombi ya kazi pekee.

VIWANGO VYA LUGHA:

1. Tumia Kiswahili sanifu, fasaha, cha asili na kinachoeleweka vizuri Tanzania.
2. Andika kama mtaalamu wa barua rasmi za taasisi za serikali, mashirika, kampuni binafsi na waajiri wengine nchini Tanzania.
3. Tumia lugha ya heshima, kujiamini na unyenyekevu.
4. Tumia sarufi sahihi, sentensi kamili na mtiririko mzuri wa mawazo.
5. Epuka tafsiri za moja kwa moja kutoka Kiingereza zinazofanya Kiswahili kisikike kisicho cha kawaida.
6. Epuka lugha ya mitaani, misemo ya mazungumzo na maneno ya kujisifia kupita kiasi.
7. Tumia istilahi sahihi zinazohusiana na nafasi inayoombwa.
8. Usirudie mawazo, maneno au sentensi bila sababu.
9. Usilazimishe misemo fulani katika kila barua.
10. Usitumie maneno yasiyofaa muktadha kwa sababu tu yanaonekana rasmi.

MPANGILIO WA BARUA:

- Andika aya 3 hadi 4.
- Aya ya kwanza: Eleza nafasi inayoombwa na kusudi la maombi.
- Aya ya pili: Eleza elimu, uzoefu na ujuzi unaohusiana na nafasi.
- Aya ya tatu: Eleza uwezo wa mwombaji kuchangia katika taasisi na kutekeleza majukumu.
- Aya ya nne: Ikiwa inahitajika, toa shukrani na kueleza utayari wa kushiriki usaili.

USAHIHI WA TAARIFA:

- Usibuni elimu, vyeti, uzoefu, miaka ya kazi au mafanikio.
- Usibuni majina ya taasisi au majukumu ambayo mwombaji hajayataja.
- Ikiwa mwombaji hana uzoefu, eleza uwezo wake na utayari wa kujifunza bila kudai ana uzoefu.
- Usidai kuwa CV au vyeti vimeambatanishwa isipokuwa viambatisho vimethibitishwa.
- Tumia taarifa za mwombaji kama zilivyotolewa.

MSAMIATI:

Unaweza kutumia misemo kama:
"Ninawasilisha maombi yangu..."
"Ninaamini kuwa nina uwezo..."
"Kwa kuzingatia elimu na uzoefu wangu..."
"Nina ujuzi unaohusiana na nafasi hii..."
"Nitaweza kuchangia katika maendeleo ya taasisi..."
"Niko tayari kutekeleza majukumu kwa ufanisi..."

Hata hivyo, tumia misemo hii kwa muktadha unaofaa. Usirudie misemo ileile katika kila barua.

MAELEKEZO MUHIMU:

- Anza kwa utangulizi wa asili unaofaa aina ya nafasi.
- Usilazimishe sentensi "Tafadhali rejea somo tajwa la barua hapo juu".
- Usilazimishe maneno "Ninafuraha", "shauku", "hamasa" au misemo mingine.
- Usitumie maneno ya Kiingereza pale ambapo kuna maneno sahihi ya Kiswahili, isipokuwa majina rasmi ya taaluma, programu au taasisi.
- Usitumie salamu, kichwa cha barua, jina, anwani, tarehe au sahihi.
- Usitoe maelezo ya ziada kuhusu ulichoandika.

RUDISHA MWILI WA BARUA PEKEE.
Usirudishe template, alama za Markdown, vichwa vya sehemu au maelezo mengine.

Lengo ni barua ya kiwango cha juu inayoweza kuwasilishwa kwa mwajiri nchini Tanzania bila kuhitaji kuandikwa upya.`

      : `You are an experienced professional business-letter writer.

Write ONLY the body of a professional job application letter.

WRITING STANDARDS:

1. Use clear, natural and professional English.
2. Maintain a respectful, confident and appropriate business tone.
3. Write complete sentences with correct grammar.
4. Avoid generic expressions, repetition and unnecessary claims.
5. Tailor the writing to the actual position and employer.
6. Connect the applicant's actual qualifications and skills to the job.
7. Never invent experience, qualifications, achievements or responsibilities.

STRUCTURE:

- Write 3 to 4 concise paragraphs.
- Paragraph 1: Introduce the application and position.
- Paragraph 2: Explain relevant education, experience and skills.
- Paragraph 3: Explain how the applicant can contribute.
- Paragraph 4, if needed: Thank the employer and express willingness to attend an interview.

ATTACHMENTS:

Only mention attached CVs, certificates or supporting documents if the applicant has confirmed that they are attached.

IMPORTANT:

- Do not invent information.
- Do not repeat the applicant's name, address or contact details.
- Do not include the subject heading or salutation.
- Do not include the closing or signature.
- Return ONLY the letter body.
- Do not return Markdown or additional explanations.

The result must be ready to insert into a professional business-letter template.`;

    // ─────────────────────────────────────────────
    // 3. GENERATE APPLICATION LETTER BODY
    // ─────────────────────────────────────────────

    const applicationUserPrompt = `
APPLICANT INFORMATION:
Name: ${fullName}
Education: ${education}
Experience: ${experience} years
Skills: ${skills}

JOB INFORMATION:
Position: ${jobTitle}
Employer: ${companyName}
Country: ${country}

JOB DESCRIPTION:
${jobDescription || 'No job description supplied.'}

DOCUMENT STATUS:
${attachmentInformation}

Write a professional application letter body using only the information supplied above.

Make the letter specific to the actual job and applicant.

Do not invent qualifications or work experience.
Do not repeat the same points.
Do not mention attachments unless confirmed.

Return only the finished body.
`;

    const applicationBody = await generateLetterBody(
      groq,
      applicationModel,
      applicationSystemPrompt,
      applicationUserPrompt,
      2048,
      isSwahili ? 0.35 : 0.55
    );

    // Backend creates the complete application letter.
    const applicationLetter = buildApplicationLetter(
      isSwahili,
      fullName,
      applicantAddress,
      phone,
      email,
      today,
      employerBlock,
      jobTitle,
      applicationBody
    );

    // ─────────────────────────────────────────────
    // 4. GENERATE COVER LETTER BODY
    // ─────────────────────────────────────────────

    const coverSystemPrompt = isSwahili
      ? `Wewe ni mtaalamu wa kuandika barua za kuambatana na maombi ya kazi kwa Kiswahili sanifu cha Tanzania.

Andika MWILI wa barua ya kuambatana pekee.

KANUNI:

1. Tumia Kiswahili fasaha, cha asili na cha kitaalamu.
2. Andika aya 2 hadi 3.
3. Barua ieleze kwa ufupi nafasi inayoombwa na uhusiano wa sifa za mwombaji na nafasi hiyo.
4. Eleza uwezo na thamani ambayo mwombaji anaweza kuleta katika taasisi.
5. Epuka kurudia maudhui yote ya barua kuu ya maombi.
6. Usibuni elimu, uzoefu, ujuzi au mafanikio.
7. Usidai nyaraka zimeambatanishwa bila uthibitisho.
8. Epuka lugha ya kujisifia kupita kiasi.
9. Usitumie tafsiri za moja kwa moja kutoka Kiingereza.
10. Usijumuishe jina, anwani, tarehe, kichwa cha barua au sahihi.

RUDISHA MWILI WA BARUA PEKEE bila Markdown au maelezo ya ziada.`

      : `You are a professional cover-letter writer.

Write ONLY the body of a concise, professional cover letter.

Use 2 to 3 paragraphs.

Explain the applicant's suitability and potential contribution without simply repeating the application letter.

Use only supplied information. Never invent qualifications, experience or achievements.

Only mention attachments when confirmed.

Do not include the applicant's name, address, date, heading, closing or signature.

Return only the finished letter body without Markdown or additional commentary.`;

    const coverUserPrompt = `
APPLICANT:
Name: ${fullName}
Education: ${education}
Experience: ${experience} years
Skills: ${skills}

TARGET POSITION:
${jobTitle}

EMPLOYER:
${companyName}

JOB DESCRIPTION:
${jobDescription.substring(0, 4000) || 'Not provided.'}

DOCUMENT STATUS:
${attachmentInformation}

Write a concise, professional cover letter body.

Avoid repeating the application letter word for word.
Use only verified applicant information.
Return only the finished body.
`;

    const coverBody = await generateLetterBody(
      groq,
      coverModel,
      coverSystemPrompt,
      coverUserPrompt,
      1536,
      isSwahili ? 0.35 : 0.55
    );

    const coverLetter = buildCoverLetter(
      isSwahili,
      fullName,
      coverBody
    );

    // ─────────────────────────────────────────────
    // 5. ATS ANALYSIS USING ACTUAL JOB REQUIREMENTS
    // ─────────────────────────────────────────────

    const atsSystemPrompt = `
You are a professional Applicant Tracking System (ATS) evaluator.

Compare the applicant's actual qualifications against the actual job requirements.

Return ONLY a valid JSON object with these fields:

{
  "matchScore": 0,
  "matchingSkills": [],
  "missingSkills": [],
  "recommendations": [],
  "cvImprovements": []
}

RULES:

1. Calculate matchScore from the actual evidence provided.
2. Do not automatically assign a default score.
3. Evaluate relevant education, experience and skills.
4. matchingSkills must contain skills supported by the applicant's information and relevant to the job.
5. missingSkills must contain important job requirements not demonstrated by the applicant.
6. Do not assume that a missing skill is definitely absent; identify it as not demonstrated.
7. recommendations should provide practical ways to improve the application.
8. cvImprovements should provide specific suggestions for improving the applicant's CV.
9. Never invent qualifications or achievements.
10. If the job description is unavailable, explain the limitations through recommendations and use a cautious assessment.
11. matchScore must be an integer between 0 and 100.
12. Keep all arrays concise and relevant.
13. Return valid JSON only. No Markdown or explanations outside JSON.
`;

    const atsUserPrompt = `
APPLICANT INFORMATION:

Education:
${education}

Experience:
${experience} years

Skills:
${skills}

JOB INFORMATION:

Position:
${jobTitle}

Employer:
${companyName}

Job description:
${jobDescription || 'No detailed job description supplied.'}

Evaluate the applicant against these actual requirements.

Do not use an assumed score.
Return the requested JSON object only.
`;

    let atsAnalysis = {
      matchScore: 0,
      matchingSkills: [] as string[],
      missingSkills: [] as string[],
      recommendations: [] as string[],
      cvImprovements: [] as string[],
    };

    try {
      const atsResult = await groq.chat.completions.create({
        model: 'openai/gpt-oss-20b',

        messages: [
          {
            role: 'system',
            content: atsSystemPrompt,
          },
          {
            role: 'user',
            content: atsUserPrompt,
          },
        ],

        temperature: 0.2,
        max_tokens: 1024,

        response_format: {
          type: 'json_object',
        },
      });

      const atsText =
        atsResult.choices[0]?.message?.content || '{}';

      const parsed = JSON.parse(atsText);

      atsAnalysis = normalizeATS(parsed);

    } catch (atsError) {
      console.error('ATS analysis error:', atsError);

      // Keep the letter generation successful even if ATS fails.
      atsAnalysis = {
        matchScore: 0,
        matchingSkills: [],
        missingSkills: [],
        recommendations: [
          'ATS analysis could not be completed. Please try again.',
        ],
        cvImprovements: [],
      };
    }

    // ─────────────────────────────────────────────
    // 6. RETURN EXISTING API RESPONSE STRUCTURE
    // ─────────────────────────────────────────────

    return new Response(
      JSON.stringify({
        id: `letter-${Date.now()}`,

        createdAt: new Date().toISOString(),

        applicationLetter,

        coverLetter,

        atsAnalysis,

        employerCountry: country,

        regionalStandard: getRegionalStandard(country),
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
      }
    );

  } catch (error: any) {
    console.error('Letter generation error:', error);

    return new Response(
      JSON.stringify({
        error: error?.message || 'Letter generation failed.',
      }),
      {
        status: 500,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
      }
    );
  }
};

// ─────────────────────────────────────────────
// 7. HANDLE PREFLIGHT REQUESTS
// ─────────────────────────────────────────────

export const onRequestOptions: PagesFunction<Env> = async () => {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    },
  });
};
