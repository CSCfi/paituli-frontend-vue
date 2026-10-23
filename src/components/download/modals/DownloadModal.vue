<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { CAlertType, CToastType } from '@cscfi/csc-ui';
import { useI18n } from 'vue-i18n';

import type { JobResponse } from '@/shared/types';
import { APP_SETTINGS, URLS } from '@/shared/constants'
import { sleep } from '@/shared/util'
import { useToasts } from '@/composables/toasts';
import { currentDataset } from '@/modules/datasets';
import { isPackageEntry } from '@/modules/preview';
import AppLink from '@/components/common/AppLink.vue';

// Opened for a single index entry via the preview/ path
const props = defineProps<{ singleFile?: boolean }>()

const { addToast } = useToasts()
const { t } = useI18n()

const showModal = ref(false)
const modalRef = ref()

const etsinLink = computed(() =>
  URLS.ETSIN_METADATA_BASE + currentDataset.value?.meta)

const licenseCheckbox = ref(false)
const licenseError = ref(false)
const licenseUrl = computed(() => currentDataset.value?.license_url)

const zipDownloadDisabled = ref(false)

const filePaths = ref<string[]>([])
const fileLabels = ref<string[]>([])
const downloadSize = ref<number>(0)

const fetching = ref(false)
const processing = ref(false)
const progress = ref(0)
const progressLabel = ref('')
const downloadError = ref(false)
const started = ref(false)

// Each submit polls its job in a "run" of its own. Cancelling, reopening or
// unmounting the modal ends the current run, and an ended run stops polling
// without touching the modal's state.
let currentRun = 0
const endRun = () => { currentRun++ }

// Large files can sit at 0 % for a long while, which reads as a stuck download.
// Show the progress-agnostic bar until the job reports actual progress.
const indeterminateProgress = computed(() => progress.value === 0 && !downloadError.value)

const open = (paths: string[], labels: string[], size: number) => {
  if (paths.length == 0)
  {
    console.error('Refusing to open download modal with zero file paths!')
    return;
  }
  if (labels.length == 0)
  {
    console.error('Refusing to open download modal with zero file labels!')
    return;
  }
  resetForm()

  if (size <= 0)
  {
    console.warn('Download modal did not expect a download size of ' + size)
  }
  else if (size > APP_SETTINGS.MAX_ZIP_SIZE)
  {
    zipDownloadDisabled.value = true
    downloadType.value = downloadTypeItems.value[1].value
  }

  filePaths.value = paths
  fileLabels.value = labels
  downloadSize.value = size

  endRun()
  started.value = false
  processing.value = false
  fetching.value = false
  showModal.value = true
}

const packageDownload = computed(() => filePaths.value.some(isPackageEntry))

const listed = (...parts: (string | undefined)[]) =>
  parts.filter(Boolean).join(', ')

const descriptionLines = computed(() => {
  const current = currentDataset.value
  if (!current) return ['none']
  const dataset = listed(current.org, current.name)
  // A single entry is named by its file; the rest of the dataset's details are
  // on the page the modal opened over.
  if (props.singleFile) {
    const file = packageDownload.value
      ? t('summary.package', { file: fileLabels.value[0] })
      : fileLabels.value[0]
    return [dataset, file]
  }
  const details =
    listed(current.scale, current.year, current.coord_sys, current.format)
  return [dataset, details].filter(Boolean)
})

const validateForm = () => {
  // We double check that download form input should not make the backend angry
  resetErrors()
  let valid = true
  if (zipDownloadDisabled.value && downloadType.value != 'LIST')
  {
    valid = false
  }
  if (licenseCheckbox.value != true) {
    licenseError.value = true
    valid = false
  }
  return valid
}


const submit = async () => {
  const current = currentDataset.value!
  if (!validateForm()) {
    return
  }

  const payload = {
    data_id: current.data_id,
    downloadType: downloadType.value,
    email: '',
    locale: 'en',
    filePaths: filePaths.value,
    filenames: fileLabels.value,
    org: current.org,
    data: current.name,
    scale: current.scale,
    year: current.year,
    coord_sys: current.coord_sys,
    format: current.format,
  }

  const run = ++currentRun
  const isCurrent = () => run == currentRun

  processing.value = true
  fetching.value = true
  progress.value = 0
  progressLabel.value = t('progress.starting')
  const submittedAt = Date.now()

  let toastErrorMessage = ''
  try {
    // Request backend to start a download job
    const response = await fetch(URLS.DOWNLOAD_API, {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json', },
    })
    if (!response.ok) {
      // The backend should always return OK - network error?
      toastErrorMessage = t('toasts.network_error')
      throw Error(`HTTP code ${response.status}`)
    }

    // Shorthand
    const assertJob = (job: JobResponse, message: string) => {
      if (job.error) {
        toastErrorMessage = message
        throw Error(job.error)
      }
    }

    // Created successfully? If yes, now we have the job's ID
    let job: JobResponse = await response.json()
    assertJob(job, job.message)
    console.log('Download service has created job ' + job.ID)

    // Periodically poll job status until it completes, which also keeps the
    // job alive on the backend. E.g. leaving the page thus cancels the job.
    const maxFailedPolls = 20 // We give up if too many polls fail for any reason.
    let failedPolls = 0
    while (isCurrent()) {
      const request = await fetch(URLS.DOWNLOAD_API + '/status/' + job.ID, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
      }).catch((e) => {
        console.warn('Download status poll failed: ', e)
        return null
      })
      if (request?.status == 404) {
        // The backend no longer knows the job, e.g. after a backend restart
        toastErrorMessage = t('toasts.stopped')
        throw Error(`Job ${job.ID} not found`)
      }
      if (!request?.ok) {
        // A network error, or the backend failing to reply OK.
        // Let's just silently try again, unless we hit our retry limit.
        if (++failedPolls == maxFailedPolls) {
          toastErrorMessage = t('toasts.connection_lost')
          throw Error(`Status poll failed ${failedPolls} times in a row`)
        }
        await sleep(1000)
        continue
      }
      failedPolls = 0

      // Job progressing okay? If yes, update progress
      job = await request.json()
      // The run may have ended while the poll was in flight
      if (!isCurrent()) break
      if (job.cancelled) {
        toastErrorMessage = t('toasts.stopped')
        throw Error(`Job ${job.ID} was cancelled by the download service`)
      }
      assertJob(job, t('toasts.something_wrong'))
      progress.value = Math.ceil(job.progress * 100)
      // Queued jobs or large files can make a job look like it's stuck at 0%,
      // so after 10 seconds at 0% the label asks the user to keep waiting.
      progressLabel.value = progress.value == 0 && Date.now() - submittedAt >= 10000
        ? t(`progress.waiting.${payload.downloadType}`)
        : t(`progress.processing.${payload.downloadType}`)
      if (job.progress >= 1.0) break
      await sleep(1000)
    }

    if (!isCurrent()) {
      fetch(URLS.DOWNLOAD_API + '/cancel/' + job.ID, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
    }
    else {
      // Download ready, start it!
      processing.value = false
      progress.value = 100
      console.log('Starting download for ' + job.ID)
      downloadJobOutput(URLS.DOWNLOAD_API + '/' + job.ID)
      started.value = true
    }

  } catch (e) {
    if (!isCurrent()) return
    downloadError.value = true
    // Caught error details should go to the log,
    // while toasts communicate the failed download to the user
    progressLabel.value = t('progress.failed')
    console.error('Download failed: ', e)
    // If the toast message is undefined at this point, either the backend did
    // not specify a reason for failure, or we tripped on something unexpected.
    if (!toastErrorMessage) toastErrorMessage = t('toasts.something_wrong')
    addToast({
      type: CToastType.Error, persistent: true, closeText: 'Okay 😔',
      message: toastErrorMessage + t('toasts.please_retry')
    }, toasts.value)
  } finally {
    if (isCurrent()) fetching.value = false
  }
}

function downloadJobOutput(url: string) {
  const a = document.createElement('a')
  a.href = url
  a.download = url.split('/').pop()!
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
}

const resetErrors = () => {
  downloadError.value = false
  licenseError.value = false
}

const resetForm = () => {
  resetErrors()
  licenseCheckbox.value = false
  downloadType.value = downloadTypeItems.value[0].value
  zipDownloadDisabled.value = false
}

// By default toasts get hidden behind the modal backdrop,
// so we need a custom toast element for addToast()
const toasts = ref<HTMLCToastsElement | null>(null)

defineExpose({ open })

const downloadTypeItems = computed(() => [
  { name: t('type.as_zip'), value: 'ZIP', disabled: zipDownloadDisabled.value },
  { name: t('type.as_list'), value: 'LIST' }
]);

const downloadType = ref()

// c-modals have built-in event which listens ESC, which does not
// respect the 'dismissable' prop, thus we have to intercept it
function onKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  if (processing.value) {
    e.preventDefault()
    e.stopPropagation()
    // Let's still nudge the modal
    const modal = modalRef.value as HTMLElement
    const dialog = modal.shadowRoot?.querySelector('dialog')
    if (dialog) {
      dialog.classList.add('nudging')
      setTimeout(() => dialog.classList.remove('nudging'), 150);
    }
  }
}
onMounted(() =>
  document.addEventListener('keydown', onKeydown, true))
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown, true)
  endRun()
})

</script>

<template>
  <c-modal v-model="showModal"
           ref="modalRef"
           :dismissable="!processing"
           v-control>
    <c-card>
      <c-card-title>{{ t("title") }}</c-card-title>
      <c-card-content v-if="!started">
        <!-- Download type (zip / file list) option -->
        <div v-if="!singleFile">
          <c-radio-group
            v-control
            :items="downloadTypeItems"
            hide-details
            v-model="downloadType">
            <div id="group-header">
              {{ t("type.title") }}
            </div>
          </c-radio-group>
          <c-alert v-if="downloadType == 'LIST'" class="list-hint" :type="CAlertType.Info">
            <span>
              {{ t('list_hint') }}
              <app-link to="/files" new-tab>
                {{ t('list_link') }}
              </app-link>
            </span>
          </c-alert>
        </div>

        <c-alert>
          <!-- eslint-disable-next-line vue/no-deprecated-slot-attribute -->
          <div slot="title">
            {{ t("summary.header") }}
          </div>
          <div>
            <p v-for="(line, index) in descriptionLines" :key="index">{{ line }}</p>
            <div class="zip-size-warning" v-if="zipDownloadDisabled">
              {{ t("summary.size_warning", { size: APP_SETTINGS.MAX_ZIP_SIZE }) }}
            </div>
            <div v-else-if="downloadType == 'ZIP'">
              {{ t("summary.info_zip", { size: downloadSize }) }}
            </div>
            <div v-else>
              {{ t("summary.info_list") }}
            </div>
          </div>
        </c-alert>

        <!-- Render the required license checkbox, if we have a license -->
        <div class="form-group" v-if="licenseUrl">
          <c-checkbox v-control
                      v-model="licenseCheckbox"
                      :hide-details="!licenseError"
                      :valid="!licenseError"
                      :validation="t('validation')"
                      required>
            {{ t("license_agree") }}
            <app-link :to="licenseUrl" new-tab>
              {{ t("license") }}
            </app-link>
          </c-checkbox>
        </div>

        <!-- Separate toasts container because the backdrop obscures global toasts -->
        <c-toasts ref="toasts" vertical="bottom" absolute="true" />
      </c-card-content>
      <c-card-content v-else>
        <div>
          <c-alert :type="CAlertType.Success">
            <!-- eslint-disable-next-line vue/no-deprecated-slot-attribute -->
            <div slot="title">
              {{ t("started.header") }}
            </div>
            {{ t("started.message") }}
          </c-alert>
          <h4>{{ t("started.citing_header") }}</h4>
          <p v-if="currentDataset?.meta" class="citation">
            {{ t("started.citing") }}
            <app-link :to="etsinLink" new-tab>{{ etsinLink }}</app-link>
          </p>
        </div>
      </c-card-content>

      <c-card-actions
        :justify="!started
          ? 'space-between'
          : 'end'">
        <c-button
          @click="endRun(); showModal = false"
          :outlined="!started">
          {{ t(started ? "close" : "cancel") }}
        </c-button>
        <div v-if="processing" id="download-progress">
          <c-progress-bar
            :value="progress"
            :indeterminate="indeterminateProgress"
            :label="` — ${progressLabel}`"
            :error="downloadError"/>
          <div
            v-if="indeterminateProgress"
            id="download-progress-label">
            {{ progressLabel }}
          </div>
        </div>
        <div v-else-if="!started" id="download-note">
          {{ t('note') }}
        </div>
        <c-button
          v-if="!started"
          :loading="fetching"
          :outlined="fetching"
          :disabled="fetching"
          @click="submit">
          {{ t("confirm") }}
        </c-button>
      </c-card-actions>
    </c-card>
  </c-modal>
</template>

<i18n>
{
  "en": {
    "title": "Download",
    "summary": {
      "header": "Download Summary",
      "size_warning": "Note: You can download selected data only as a file list, as the selection size exceeds the allowed ZIP file size limit of {size} MB.",
      "info_zip": "Your download will be a ZIP file with an estimated size of {size} MB.",
      "info_list": "Your download will be a text file, which contains the paths of all selected map sheets.",
      "package": "{file} and its accompanying files",
    },
    "type": {
      "title": "Download type",
      "as_zip": "ZIP file",
      "as_list": "File list",
    },
    "list_hint": "File list -option downloads data paths as a text file for ",
    "list_link": "batch download",
    "license_agree": "I agree to the",
    "license": "dataset license",
    "validation": "This is mandatory",
    "confirm": "Download",
    "cancel": "Cancel",
    "close": "Close",
    "toasts": {
      "network_error": "Failed to contact download service. Check your internet connection. ",
      "something_wrong": "Something went wrong while processing your download. ",
      "stopped": "Preparing your download was interrupted. Please try again. ",
      "connection_lost": "Lost connection to the download service. Please check your internet connection and try again. ",
      "please_retry": "If the problem persists, please contact CSC.",
    },
    "note": "Preparing your download may take a moment. Please wait on this page until the download has started.",
    "progress": {
      "starting": "Starting...",
      "waiting": {
        "ZIP": "Generating ZIP file. Please keep waiting...",
        "LIST": "Generating file list. Please keep waiting...",
      },
      "processing": {
        "ZIP": "Generating ZIP file...",
        "LIST": "Generating file list...",
      },
      "failed": "Failed!",
    },
    "started": {
      "header": "Thank you for using Paituli",
      "message": "The file download has started. If you can't find it, check your browser's Downloads folder. If you have any problems, please contact CSC.",
      "citing_header": "Citation",
      "citing": "If you use the dataset for a publication, please cite according to the citation information is available on Etsin:",
    },
  },
  "fi": {
    "title": "Aineiston lataus",
    "summary": {
      "header": "Yhteenveto",
      "size_warning": "Huom: Voit ladata valitun datan vain tiedostolistana, koska valinnan koko ylittää sallitun ZIP-tiedoston kokorajan {size} MB.",
      "info_zip": "Latauksesi on ZIP-tiedosto, jonka arvioitu koko on {size} MB.",
      "info_list": "Latauksesi on tekstitiedosto, joka sisältää kaikkien valittujen karttalehtien polut.",
      "package": "{file} ja siihen liittyvät oheistiedostot",
    },
    "type": {
      "title": "Latauksen tyyppi",
      "as_zip": "ZIP-tiedosto",
      "as_list": "Tiedostolista",
    },
    "list_hint": "Tiedostolista -optio lataa valittujen karttalehtien polut tekstitiedostona, jota käytetään ",
    "list_link": "massalatauksessa",
    "license_agree": "Hyväksyn",
    "license": "aineiston lisenssin",
    "validation": "Pakollinen",
    "confirm": "Lataa",
    "cancel": "Peruuta",
    "close": "Sulje",
    "toasts": {
      "network_error": "Yhteydenotto latauspalveluun epäonnistui. Tarkista internet-yhteytesi. ",
      "something_wrong": "Jotain meni pieleen latauksen käsittelyn aikana. ",
      "stopped": "Latauksen valmistelu keskeytyi. Yritä uudelleen. ",
      "connection_lost": "Yhteys latauspalveluun katkesi. Tarkista internet-yhteytesi ja yritä uudelleen. ",
      "please_retry": "Jos ongelma jatkuu, ota yhteyttä CSC:hen.",
    },
    "note": "Latauksen valmistelu voi kestää hetken. Odotathan tällä sivulla, kunnes lataus on alkanut.",
    "progress": {
      "starting": "Käynnistetään...",
      "waiting": {
        "ZIP": "Luodaan ZIP-tiedostoa. Odotathan vielä...",
        "LIST": "Luodaan tiedostolistaa. Odotathan vielä...",
      },
      "processing": {
        "ZIP": "Luodaan ZIP-tiedostoa...",
        "LIST": "Luodaan tiedostolistaa...",
      },
      "failed": "Epäonnistui!",
    },
    "started": {
      "header": "Kiitos, että käytit Paitulia",
      "message": "Lataus alkoi automaattisesti. Jos et löydä tiedostoa, tarkista selaimesi lataukset-kansio. Jos sinulla on ongelmia, ota yhteyttä CSC:hen.",
      "citing_header": "Lähdeviitteet",
      "citing": "Jos käytät aineistoa julkaisuun, muistathan lisätä viittauksen aineistoon. Viittaustiedot löytyvät Etsimestä:",
    },
  },
}
</i18n>

<style scoped>

.zip-size-warning {
  color: var(--c-warning-600);
}
c-button {
  --c-button-outlined-background-color: unset !important;
  --c-button-outlined-background-color-hover: unset !important;
  --c-button-outlined-border-color: unset !important;
  --c-button-background-color-hover: var(--c-tertiary-500);
}
#download-progress {
  width: 100%;
}
#download-progress-label {
  font-size: 14px;
  margin-top: 2px;
  text-align: end;
  color: var(--c-tertiary-500);
}
c-progress-bar {
  width: 100%;
  color: var(--c-tertiary-500);

  &[error="true"] {
    color: var(--c-error-600);
    --c-progress-bar-color: var(--c-error-600);
  }
}
c-alert p {
  overflow-wrap: anywhere;
  margin: 0 0 .5em 0;
}
.citation {
  overflow-wrap: anywhere;
}
#group-header {
  font-weight: bold;
}
.list-hint {
  display: block;
  margin-top: .5em;
}
c-card {
  --c-card-gap: 1.25em;
}
#download-note {
  font-size: smaller;
  color: var(--c-tertiary-800)
}
</style>
